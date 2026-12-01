/* Lightweight ABC viewer with header toggles and single tablature layer.
 * Depends on abcjs-basic-min.js being loaded first.
 */
(function(global) {
  // Prevent duplicate script execution from creating multiple viewer instances
  // with independent playback state and event handlers.
  if (global.ABCViewer && global.ABCViewer.__jamBuddySingleton) {
    return;
  }

  const STORAGE_KEY = 'jamBuddyAbcViewerState';

  function getStorage() {
    if (typeof window === 'undefined') return null;
    try {
      return window.localStorage;
    } catch (error) {
      console.warn('ABCViewer: localStorage unavailable', error);
      return null;
    }
  }

  function normalizeClefMode(raw) {
    if (raw === null || typeof raw === 'undefined') return 'treble';
    const value = String(raw).trim().toLowerCase();
    switch (value) {
      case 'auto':
        return 'auto';
      case 'treble':
      case 'g':
      case 'treble8':
      case 'treble-8':
      case 'treble_8':
        return 'treble';
      case 'alto':
      case 'c3':
        return 'alto';
      case 'tenor':
      case 'c4':
        return 'tenor';
      case 'bass':
      case 'f':
        return 'bass';
      default:
        return 'treble';
    }
  }

  // Header fields offered as tune filters. values() turns a tune's headers into [match key, label]
  // pairs. Types and keys are normalized like the tune library's (library-search.js), so its
  // search results can be filtered by them too.
  const stripComment = (value) => String(value || '').replace(/%.*/, '').replace(/\s+/g, ' ').trim();
  const TUNE_FACETS = [
    { id: 'type', label: 'Type', library: true, values: (headers) => {
      const library = window.JamBuddyLibrary;
      const type = library.category((headers.R || []).join(' '), stripComment((headers.M || [])[0]));
      return [[type, library.typeLabel(type)]];
    } },
    { id: 'key', label: 'Key', library: true, values: (headers) => (headers.K || [])
      .map((value) => window.JamBuddyLibrary.normalizeKey(value)).filter(Boolean)
      .map((key) => [key, window.JamBuddyLibrary.keyLabel(key)]) },
    { id: 'meter', label: 'Meter', values: (headers) => (headers.M || [])
      .map((value) => stripComment(value).replace(/\s+/g, ''))
      // Common time (C) and cut time (C|) are both written in four.
      .map((meter) => (meter === 'C' || meter === 'C|' ? '4/4' : meter))
      .filter(Boolean).map((meter) => [meter, meter]) },
    ...[['composer', 'Composer', 'C'], ['origin', 'Origin', 'O']].map(([id, label, header]) => ({
      id, label, values: (headers) => (headers[header] || []).map(stripComment).filter(Boolean)
        .map((value) => [value.toLocaleLowerCase(), value])
    }))
  ];
  // The search results list shows this many tunes; the tune menu lists them all.
  const RESULTS_SHOWN = 200;

  function applyClefOverride(abcText, clefMode) {
    try {
      if (!abcText || typeof abcText !== 'string') return abcText;
      const target = normalizeClefMode(clefMode);
      if (target === 'auto') return abcText;
      const clefRegex = /(clef\s*=\s*)([^\s]+)/i;
      let appliedToVoice = false;
      const processed = abcText.split('\n').map(line => {
        const trimmed = line.trimStart();
        if (!trimmed.startsWith('V:') || trimmed.startsWith('[V:')) return line;
        const leading = line.substring(0, line.length - trimmed.length);
        const commentIndex = trimmed.indexOf('%');
        let body = commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed;
        const comment = commentIndex >= 0 ? trimmed.slice(commentIndex) : '';
        if (clefRegex.test(body)) {
          body = body.replace(clefRegex, (_, prefix) => prefix + target);
        } else {
          const needsSpace = body.length > 0 && !/\s$/.test(body);
          body = body + (needsSpace ? ' ' : '') + 'clef=' + target;
        }
        appliedToVoice = true;
        return leading + body + comment;
      });
      if (!appliedToVoice) {
        let updatedKey = false;
        const keyRegex = /^K:\s*/i;
        return processed.map(line => {
          if (updatedKey) return line;
          const trimmed = line.trimStart();
          if (!keyRegex.test(trimmed)) return line;
          const leading = line.substring(0, line.length - trimmed.length);
          const commentIndex = trimmed.indexOf('%');
          let body = commentIndex >= 0 ? trimmed.slice(0, commentIndex) : trimmed;
          const comment = commentIndex >= 0 ? trimmed.slice(commentIndex) : '';
          if (clefRegex.test(body)) {
            body = body.replace(clefRegex, (_, prefix) => prefix + target);
          } else {
            const needsSpace = body.length > 0 && !/\s$/.test(body);
            body = body + (needsSpace ? ' ' : '') + 'clef=' + target;
          }
          updatedKey = true;
          return leading + body + comment;
        }).join('\n');
      }
      return processed.join('\n');
    } catch (error) {
      console.warn('ABCViewer: applyClefOverride failed', error);
      return abcText;
    }
  }

  // --- Harmony (high / low) ---------------------------------------------
  // Rewrites every melody note as a harmony note. When the tune has chord
  // symbols, a melody note that is a chord tone moves to the next chord tone
  // above (high) or below (low) — the usual bluegrass/old-time harmony part.
  // Notes outside the chord, and tunes without chords, use the diatonic third
  // above or below in the tune's key.
  const HARMONY_LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
  const HARMONY_NATURAL_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const HARMONY_LETTER_FIFTHS = { F: -1, C: 0, G: 1, D: 2, A: 3, E: 4, B: 5 };
  const HARMONY_MODE_OFFSETS = { maj: 0, ion: 0, mix: -1, dor: -2, m: -3, min: -3, aeo: -3, phr: -4, lyd: 1, loc: -5 };

  function harmonyKeyAccidentals(keyField) {
    // Returns { letter: semitone offset } for a K: field value.
    const acc = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
    const body = String(keyField || '').replace(/%.*$/, '').replace(/\b\w+\s*=\s*\S+/g, ' ').trim();
    const m = body.match(/^([A-G])([#b]?)\s*([A-Za-z]*)/);
    if (m) {
      let fifths = HARMONY_LETTER_FIFTHS[m[1]] + (m[2] === '#' ? 7 : m[2] === 'b' ? -7 : 0);
      const mode = (m[3] || '').toLowerCase();
      const modeKey = mode === '' ? 'maj' : (mode === 'm' ? 'm' : mode.slice(0, 3));
      fifths += HARMONY_MODE_OFFSETS[modeKey] ?? 0;
      fifths = Math.max(-7, Math.min(7, fifths));
      if (fifths > 0) 'FCGDAEB'.slice(0, fifths).split('').forEach(l => { acc[l] = 1; });
      if (fifths < 0) 'BEADGCF'.slice(0, -fifths).split('').forEach(l => { acc[l] = -1; });
    }
    // Explicit accidentals, e.g. "K:D exp ^f _b" or "K:Ador ^c".
    const explicit = body.slice(m ? m[0].length : 0).match(/(\^\^|__|\^|_|=)([A-Ga-g])/g) || [];
    explicit.forEach(tok => {
      const letter = tok.slice(-1).toUpperCase();
      const sign = tok.slice(0, -1);
      acc[letter] = sign === '^^' ? 2 : sign === '^' ? 1 : sign === '__' ? -2 : sign === '_' ? -1 : 0;
    });
    return acc;
  }

  function harmonyParseChord(text) {
    // Returns [{ letterIdx, pc }] for the triad of a chord symbol, or null.
    const s = String(text || '').trim().replace(/^\(|\)$/g, '');
    const m = s.match(/^([A-G])([#b♯♭]?)(.*)$/);
    if (!m) return null;
    const rootIdx = HARMONY_LETTERS.indexOf(m[1]);
    const rootPc = (HARMONY_NATURAL_PC[m[1]] + (/[#♯]/.test(m[2]) ? 1 : /[b♭]/.test(m[2]) ? -1 : 0) + 12) % 12;
    const q = m[3].split('/')[0];
    let third = 4, fifth = 7, thirdSteps = 2;
    if (/^(dim|°|o(?![a-z]))/.test(q)) { third = 3; fifth = 6; }
    else if (/^(aug|\+)/.test(q)) { fifth = 8; }
    else if (/^(m(?!aj)|min|-)/.test(q)) { third = 3; }
    if (/sus2/.test(q)) { third = 2; thirdSteps = 1; }
    else if (/sus/.test(q)) { third = 5; thirdSteps = 3; }
    const tones = [{ steps: 0, semis: 0 }, { steps: thirdSteps, semis: third }, { steps: 4, semis: fifth }];
    if (/^5$/.test(q)) tones.splice(1, 1);
    return tones.map(t => ({ letterIdx: (rootIdx + t.steps) % 7, pc: (rootPc + t.semis) % 12 }));
  }

  function applyHarmony(abcText, mode) {
    if (mode !== 'high' && mode !== 'low') return abcText;
    if (!abcText || typeof abcText !== 'string') return abcText;
    try {
      const up = mode === 'high';
      let keyAcc = harmonyKeyAccidentals('C');
      let inBody = false;
      let titled = false;
      let chord = null;
      let inBar = {};   // melody accidentals within the bar, by "Letter+octave"
      let outBar = {};  // accidentals already written in the harmony bar
      const resetBar = () => { inBar = {}; outBar = {}; };

      const noteMidi = (letterIdx, octave, accidental) =>
        60 + octave * 12 + HARMONY_NATURAL_PC[HARMONY_LETTERS[letterIdx]] + accidental;

      const spell = (letterIdx, octave, accidental) => {
        const letter = HARMONY_LETTERS[letterIdx];
        const keyA = keyAcc[letter];
        const id = letter + octave;
        const current = Object.prototype.hasOwnProperty.call(outBar, id) ? outBar[id] : keyA;
        let prefix = '';
        if (current !== accidental) {
          prefix = accidental === 2 ? '^^' : accidental === 1 ? '^' : accidental === -1 ? '_' : accidental === -2 ? '__' : '=';
          outBar[id] = accidental;
        }
        const name = octave >= 1 ? letter.toLowerCase() + "'".repeat(octave - 1) : letter + ','.repeat(-octave);
        return prefix + name;
      };

      const harmonize = (letterIdx, octave, accidental) => {
        const midi = noteMidi(letterIdx, octave, accidental);
        const pc = ((midi % 12) + 12) % 12;
        if (chord && chord.some(t => t.pc === pc)) {
          // Chord tone: move to the neighbouring chord tone above/below.
          let best = null;
          chord.forEach(t => {
            for (let o = octave - 2; o <= octave + 2; o++) {
              const natural = noteMidi(t.letterIdx, o, 0);
              let acc = t.pc - (((natural % 12) + 12) % 12);
              if (acc > 6) acc -= 12;
              if (acc < -6) acc += 12;
              const cand = natural + acc;
              const ok = up ? cand > midi : cand < midi;
              if (!ok) continue;
              if (!best || (up ? cand < best.midi : cand > best.midi)) best = { midi: cand, letterIdx: t.letterIdx, octave: o, acc };
            }
          });
          if (best && Math.abs(best.acc) <= 2) return spell(best.letterIdx, best.octave, best.acc);
        }
        // Diatonic third in the key.
        let idx = letterIdx + (up ? 2 : -2);
        let oct = octave;
        if (idx > 6) { idx -= 7; oct += 1; }
        if (idx < 0) { idx += 7; oct -= 1; }
        return spell(idx, oct, keyAcc[HARMONY_LETTERS[idx]]);
      };

      const processBodyLine = (line) => {
        let out = '';
        let i = 0;
        while (i < line.length) {
          const ch = line[i];
          if (ch === '%') { out += line.slice(i); break; }
          if (ch === '"') {
            const end = line.indexOf('"', i + 1);
            const content = end < 0 ? line.slice(i + 1) : line.slice(i + 1, end);
            if (!/^[\^_<>@]/.test(content)) chord = harmonyParseChord(content);
            out += end < 0 ? line.slice(i) : line.slice(i, end + 1);
            i = end < 0 ? line.length : end + 1;
            continue;
          }
          if (ch === '!' || ch === '+') {
            const end = line.indexOf(ch, i + 1);
            if (end > i) { out += line.slice(i, end + 1); i = end + 1; continue; }
          }
          if (ch === '[' && /^\[[A-Za-z]:/.test(line.slice(i))) {
            const end = line.indexOf(']', i);
            const field = end < 0 ? line.slice(i) : line.slice(i, end + 1);
            if (/^\[K:/.test(field)) { keyAcc = harmonyKeyAccidentals(field.slice(3, -1)); resetBar(); }
            out += field;
            i = end < 0 ? line.length : end + 1;
            continue;
          }
          if (ch === '|' || ch === ':' || (ch === '[' && /^\[[|\d]/.test(line.slice(i)))) {
            resetBar();
            out += ch; i++;
            continue;
          }
          const nm = line.slice(i).match(/^(\^\^|__|\^|_|=)?([A-Ga-g])([',]*)/);
          if (nm) {
            const letter = nm[2].toUpperCase();
            const letterIdx = HARMONY_LETTERS.indexOf(letter);
            let octave = nm[2] === letter ? 0 : 1;
            for (const c of nm[3]) octave += c === "'" ? 1 : -1;
            const id = letter + octave;
            let accidental;
            if (nm[1]) {
              accidental = nm[1] === '^^' ? 2 : nm[1] === '^' ? 1 : nm[1] === '__' ? -2 : nm[1] === '_' ? -1 : 0;
              inBar[id] = accidental;
            } else {
              accidental = Object.prototype.hasOwnProperty.call(inBar, id) ? inBar[id] : keyAcc[letter];
            }
            out += harmonize(letterIdx, octave, accidental);
            i += nm[0].length;
            continue;
          }
          out += ch; i++;
        }
        return out;
      };

      return abcText.split('\n').map(line => {
        const trimmed = line.trimStart();
        const field = trimmed.match(/^([A-Za-z+]):(.*)$/);
        if (field) {
          const tag = field[1];
          if (tag === 'X') { inBody = false; titled = false; chord = null; keyAcc = harmonyKeyAccidentals('C'); resetBar(); }
          if (tag === 'K') { keyAcc = harmonyKeyAccidentals(field[2]); inBody = true; resetBar(); }
          if (tag === 'T' && !inBody && !titled) {
            titled = true;
            return line + (up ? ' (high harmony)' : ' (low harmony)');
          }
          return line;
        }
        if (!inBody || /^%/.test(trimmed) || trimmed === '') return line;
        return processBodyLine(line);
      }).join('\n');
    } catch (error) {
      console.warn('ABCViewer: applyHarmony failed', error);
      return abcText;
    }
  }

  const Viewer = {
    state: {
      harmony: 'none', // none|high|low
      vt: 0,
      octaveShift: 0,
      minOctaveShift: -2,
      maxOctaveShift: 2,
      clef: 'auto',
      clefUserOverride: false,
  octaveUserOverride: false,
      // headerVisibility removed — header toggles are handled in native apps only
  layer: 'none', // none|guitar|mandolin|ukulele|baritone|banjo|viola|bass|cello
      stripChordsForTabs: false,
      inputId: null,
      paperId: null,
      fullAbc: '',
      tunes: [],
      selectedX: null,
      crossCollectionTunes: [],
      // Matches from the ABC tune library (library-search.js), for the query they answer.
      libraryResults: null,
      initialSearchQuery: '',
      activeHeaderFilters: {},
      availableHeaderFilters: [],
      collectionLoaded: false,
      searchIndexLoaded: false,
      searchIndexPromise: null,
      // audio state
      audioContext: null,
      synth: null,
      isPlaying: false,
      repeatPlayback: false,
      playbackPending: false,
      lastVisualObj: null,
      currentTempo: null,
      currentTempoUnit: null, // e.g., '1/4' if Q:1/4=120 was present
      selectedIndex: -1,
      tuneSearchQuery: '',
      filteredTunes: [],
      theme: { bg: '#ffffff', fg: '#000000' },
      playFinishTimer: null,
      timer: null,
      highlighted: [],
      // Elements temporarily highlighted by TimingCallbacks for current-note
      // cursor progression. Kept separate from `highlighted` so persistent
      // selections remain when playback stops.
      timerHighlighted: [],
      enableHighlight: false,
      playbackMode: 'mixed', // 'mixed', 'chords', 'melody'
      synthControl: null,
      synthUiEl: null,
      finishTimeout: null,
      renderScale: 100, // percent of available paper height the rendered SVG may fill
      // cursor state
      _cursorBallInit: false,
      cursorBallEl: null,
      // metronome/count-in state
      metronomeEnabled: false,
      metronomeTimer: null,
      metronomeBeat: 0,
      metronomeDisplayEl: null,
      metronomeCountCancel: false,
      isCountingIn: false,
      leadInEnabled: true
    },
    collectionSelections: {},
    preferencesLoaded: false,

    instruments: {
      guitar: { instrument: 'guitar', tuning: ["E,","A,","D","G","B","e"], label: 'Guitar' },
      mandolin: { instrument: 'violin', tuning: ["G,","D","A","e"], label: 'Mandolin' },
      ukulele: { instrument: 'violin', tuning: ["G,","C","E","A"], label: 'Ukulele' },
      baritone: { instrument: 'violin', tuning: ["D,","G,","B,","E"], label: 'Baritone' },
      banjo: { instrument: 'fiveString', tuning: ["D,","G,","B,","D","G"], label: 'Banjo' },
  viola: { instrument: 'violin', tuning: ["C,","G,","D","A"], label: 'Viola' },
  cello: { instrument: 'violin', tuning: ["C,,","G,,","D,","A,"], label: 'Cello' },
  bass: { instrument: 'violin', tuning: ["E,,","A,,","D,","G,"], label: 'Bass' }
    },

    loadPersistedState: function() {
      if (this.preferencesLoaded) return;
      this.preferencesLoaded = true;
      const storage = getStorage();
      if (!storage) return;
      try {
        const raw = storage.getItem(STORAGE_KEY);
        if (!raw) return;
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object') return;
        if (typeof data.enableHighlight === 'boolean') {
          this.state.enableHighlight = data.enableHighlight;
        }
        if (typeof data.repeatPlayback === 'boolean') {
          this.state.repeatPlayback = data.repeatPlayback;
        }
        if (typeof data.metronomeEnabled === 'boolean') {
          this.state.metronomeEnabled = data.metronomeEnabled;
        }
        if (typeof data.leadInEnabled === 'boolean') {
          this.state.leadInEnabled = data.leadInEnabled;
        }
        if (typeof data.clef === 'string') {
          this.state.clef = normalizeClefMode(data.clef);
          this.state.clefUserOverride = true;
        }
        if (typeof data.octaveShift === 'number' && Number.isFinite(data.octaveShift)) {
          const rounded = Math.round(data.octaveShift);
          const clamped = Math.min(this.state.maxOctaveShift, Math.max(this.state.minOctaveShift, rounded));
          this.state.octaveShift = clamped;
        }
        if (typeof data.octaveUserOverride === 'boolean') {
          this.state.octaveUserOverride = data.octaveUserOverride;
        }
        if (data.selectedTunes && typeof data.selectedTunes === 'object') {
          this.collectionSelections = { ...data.selectedTunes };
        }
      } catch (error) {
        console.warn('ABCViewer: failed to load persisted state', error);
      }
    },

    persistState: function() {
      const storage = getStorage();
      if (!storage) return;
      try {
        const payload = {
          enableHighlight: !!this.state.enableHighlight,
          repeatPlayback: !!this.state.repeatPlayback,
          metronomeEnabled: !!this.state.metronomeEnabled,
          leadInEnabled: !!this.state.leadInEnabled,
          clef: normalizeClefMode(this.state.clef),
          octaveShift: this.state.octaveShift || 0,
          octaveUserOverride: !!this.state.octaveUserOverride,
          selectedTunes: this.collectionSelections || {}
        };
        storage.setItem(STORAGE_KEY, JSON.stringify(payload));
      } catch (error) {
        console.warn('ABCViewer: failed to persist state', error);
      }
    },

    getTunePath: function(slug) {
      if (!slug || slug === 'old-time-jam-tunes') return '/abc';
      return `/abc/${slug}`;
    },

    setLoadStatus: function(message, isError) {
      const statusEl = document.getElementById('abcLoadStatus');
      if (!statusEl) return;
      statusEl.textContent = message || '';
      statusEl.classList.remove('text-blue-300', 'text-red-300', 'hidden');
      if (isError) {
        statusEl.classList.add('text-red-300');
      } else if (message) {
        statusEl.classList.add('text-blue-300');
      } else {
        statusEl.classList.add('hidden');
      }
    },

    ensureCollectionLoaded: async function() {
      if (this.state.collectionLoaded) return true;
      const input = document.getElementById(this.state.inputId);
      if (!input) return false;
      const src = input.dataset ? input.dataset.collectionSrc : '';
      if (!src) {
        this.setLoadStatus('Collection source is missing.', true);
        return false;
      }
      try {
        this.setLoadStatus('Loading collection...', false);
        const response = await fetch(src);
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        // Older collections are often Windows-1252 rather than UTF-8.
        const bytes = await response.arrayBuffer();
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch (_) {
          text = new TextDecoder('windows-1252').decode(bytes);
        }
        input.value = text || '';
        this.state.fullAbc = input.value;
        this.state.collectionLoaded = true;
        this.setLoadStatus('', false);
        return true;
      } catch (error) {
        console.warn('ABCViewer: failed to load collection', error);
        this.setLoadStatus('Failed to load collection.', true);
        return false;
      }
    },

    /** All-tunes collections: loads the genre's tune list (each tune once, with its versions). */
    ensureTuneListLoaded: async function() {
      if (this.state.collectionLoaded) return true;
      const input = document.getElementById(this.state.inputId);
      try {
        this.setLoadStatus('Loading tunes...', false);
        const response = await fetch(input.dataset.tuneList);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const list = await response.json();
        this.state.tuneList = list;
        this.state.tunes = (list.tunes || []).map(([id, title, type, titles, versions]) => this.prepareSearchTune({
          x: id, baseX: id, title, titles: [title, ...(titles || [])], versions, abc: '',
          headers: { R: [type], K: [...new Set(versions.map((version) => version[3]).filter(Boolean))] }
        }));
        // Tunes sharing a title (a reel and a polka, say) are told apart by type in the tune menu.
        const titleCounts = {};
        this.state.tunes.forEach((tune) => { titleCounts[tune.title] = (titleCounts[tune.title] || 0) + 1; });
        this.state.tunes.forEach((tune) => {
          const type = tune.facets.type[0];
          if (titleCounts[tune.title] > 1 && type) tune.menuLabel = `${tune.title} · ${type[1]}`;
        });
        this.state.filteredTunes = this.state.tunes;
        this.state.collectionLoaded = true;
        this.setLoadStatus('', false);
        // Tunes load one at a time, so there's no whole collection to export.
        const exportFull = document.getElementById('exportFullAbc');
        if (exportFull) exportFull.hidden = true;
        const versionSelect = document.getElementById('versionSelect');
        if (versionSelect) {
          versionSelect.addEventListener('change', () => {
            const hit = (this.state.tunes || [])[this.state.selectedIndex];
            if (hit && hit.versions) this.showTuneVersion(hit, versionSelect.value);
          });
        }
        return true;
      } catch (error) {
        console.warn('ABCViewer: failed to load tune list', error);
        this.setLoadStatus('Failed to load tunes.', true);
        return false;
      }
    },

    /** Where a version of a tune comes from, and its key. */
    versionLabel: function(version) {
      const names = (this.state.tuneList && this.state.tuneList.sources) || {};
      const [, , , key, source, also] = version;
      const label = [names[source] || source, key ? window.JamBuddyLibrary.keyLabel(key) : ''].filter(Boolean).join(' · ');
      return also && also.length ? `${label} (also in ${also.map((id) => names[id] || id).join(', ')})` : label;
    },

    /** Resolves to a version's ABC, from its file (each file is fetched once). */
    loadVersionAbc: function(version) {
      const list = this.state.tuneList;
      const path = list.files[version[1]];
      const url = path.startsWith('/') ? path : list.base + path.split('/').map(encodeURIComponent).join('/');
      this.versionFiles = this.versionFiles || new Map();
      if (!this.versionFiles.has(url)) {
        this.versionFiles.set(url, fetch(url).then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const bytes = await response.arrayBuffer();
          let text;
          try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          } catch (_) {
            text = new TextDecoder('windows-1252').decode(bytes);
          }
          // Numbered as the library numbers a file's tunes (jambuddy-abc's build_index.py).
          const parts = text.replace(/\r\n?/g, '\n').replace(/^\ufeff/, '').split(/(?=^X:\s*\S)/m);
          // Drop the file header before the first tune (unlike Python's, this split yields no empty one).
          return /^X:\s*\S/.test(parts[0] || '') ? parts : parts.slice(1);
        }).catch((error) => {
          this.versionFiles.delete(url);
          throw error;
        }));
      }
      return this.versionFiles.get(url).then((tunes) => {
        if (!tunes[version[2]]) throw new Error('Tune not found in its file');
        return tunes[version[2]].trim();
      });
    },

    /** Shows a version of a tune from an all-tunes collection ([versionId], else the first). */
    showTuneVersion: function(hit, versionId) {
      const version = hit.versions.find((v) => v[0] === versionId) || hit.versions[0];
      hit.abc = '';
      const request = this.state.versionRequest = {};
      this.setLoadStatus('Loading tune...', false);
      this.loadVersionAbc(version).then((abc) => {
        if (this.state.versionRequest !== request) return; // Another tune or version was chosen meanwhile.
        hit.abc = abc;
        hit.versionId = version[0];
        this.setLoadStatus('', false);
        this.selectTuneByX(hit.x);
      }).catch((error) => {
        if (this.state.versionRequest !== request) return;
        console.warn('ABCViewer: failed to load tune version', error);
        this.setLoadStatus('Could not load this version of the tune.', true);
      });
    },

    renderVersionPicker: function(hit) {
      const picker = document.getElementById('versionPicker');
      const select = document.getElementById('versionSelect');
      if (!picker || !select) return;
      picker.classList.remove('hidden');
      picker.classList.add('flex');
      const count = hit.versions.length;
      select.replaceChildren(...hit.versions.map((version, index) =>
        new Option(`${count > 1 ? `${index + 1} of ${count}: ` : ''}${this.versionLabel(version)}`, version[0])));
      select.value = hit.versionId;
    },

    /** All-tunes collections: links name the tune and version shown. */
    syncTuneUrl: function(hit) {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('tune', hit.x);
        url.searchParams.set('v', hit.versionId);
        if (url.href !== window.location.href) history.replaceState(history.state, '', url);
      } catch (_) {}
    },

    ensureSearchIndexLoaded: async function() {
      if (this.state.searchIndexLoaded) return this.state.crossCollectionTunes || [];
      if (this.state.searchIndexPromise) return this.state.searchIndexPromise;
      this.state.searchIndexPromise = fetch('/abc/search-index.json')
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json();
        })
        .then((parsed) => {
          const tunes = (Array.isArray(parsed) ? parsed : []).map((tune) => this.prepareSearchTune(tune));
          this.state.crossCollectionTunes = tunes;
          this.state.searchIndexLoaded = true;
          return tunes;
        })
        .catch((error) => {
          console.warn('ABCViewer: failed to load search index', error);
          this.state.crossCollectionTunes = [];
          return [];
        })
        .finally(() => {
          this.state.searchIndexPromise = null;
        });
      return this.state.searchIndexPromise;
    },

    readInitialQueryState: function() {
      try {
        const params = new URLSearchParams(window.location.search || '');
        return {
          tune: params.get('tune') || '',
          // Position of the tune in the file, to tell apart tunes that share an X number.
          n: params.get('n') || '',
          search: params.get('search') || '',
          // All-tunes collections: the version of the tune to show.
          v: params.get('v') || '',
          filters: Object.fromEntries(TUNE_FACETS.map((facet) => [facet.id, params.get(facet.id)]).filter(([, value]) => value))
        };
      } catch (_) {
        return { tune: '', n: '', search: '', v: '', filters: {} };
      }
    },

    extractHeaderMetadata: function(lines) {
      const headers = {};
      for (const rawLine of lines || []) {
        const line = typeof rawLine === 'string' ? rawLine : '';
        const match = line.match(/^([A-Za-z]):\s*(.*)$/);
        if (!match) continue;
        const header = match[1].toUpperCase();
        const value = (match[2] || '').trim();
        if (!value || header === 'X' || header === 'T') continue;
        if (!headers[header]) headers[header] = [];
        if (!headers[header].includes(value)) headers[header].push(value);
      }
      return headers;
    },

    /** Adds what search and filters need to a parsed tune (title, titles, headers). */
    prepareSearchTune: function(tune) {
      const library = window.JamBuddyLibrary;
      const titles = tune.titles && tune.titles.length ? tune.titles : [tune.title || ''];
      tune.search = titles.map(library.normalize);
      tune.cores = titles.map(library.core);
      tune.facets = {};
      TUNE_FACETS.forEach((facet) => { tune.facets[facet.id] = facet.values(tune.headers || {}); });
      return tune;
    },

    /** Filters for this collection: facets whose values tell its tunes apart, with tune counts. */
    buildHeaderFilterOptions: function() {
      const tunes = this.state.tunes || [];
      const options = TUNE_FACETS.map((facet) => {
        const counts = new Map();
        tunes.forEach((tune) => {
          new Map((tune.facets || {})[facet.id] || []).forEach((label, key) => {
            const entry = counts.get(key) || { key, label, count: 0 };
            entry.count += 1;
            counts.set(key, entry);
          });
        });
        const values = [...counts.values()]
          .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
        return { id: facet.id, label: facet.label, values };
      }).filter((entry) => entry.values.length > 1);
      this.state.availableHeaderFilters = options;
      return options;
    },

    renderHeaderFilters: function() {
      const container = document.getElementById('abcHeaderFilters');
      if (!container) return;
      const options = this.buildHeaderFilterOptions();
      const active = this.state.activeHeaderFilters = this.state.activeHeaderFilters || {};
      // Drop filters (say, from a shared link) this collection has no tunes for.
      Object.keys(active).forEach((id) => {
        const entry = options.find((option) => option.id === id);
        if (!entry || !entry.values.some((value) => value.key === active[id])) delete active[id];
      });
      // The Filters button only shows when this collection has something to filter by.
      const toggle = document.getElementById('tuneFiltersToggle');
      if (toggle) {
        toggle.classList.toggle('hidden', !options.length);
        toggle.classList.toggle('flex', !!options.length);
      }
      if (!options.length) this.setFiltersOpen(false);
      container.replaceChildren(...options.map((entry) => {
        const wrapper = document.createElement('label');
        wrapper.className = 'flex min-w-0 flex-col gap-1';

        const label = document.createElement('span');
        label.className = 'text-[11px] font-semibold uppercase tracking-wide text-gray-400';
        label.textContent = entry.label;

        const select = document.createElement('select');
        select.className = 'w-full rounded border border-gray-700 bg-black p-2 text-sm text-gray-200';
        select.dataset.facet = entry.id;
        select.append(new Option(`Any ${entry.label.toLocaleLowerCase()}`, ''),
          ...entry.values.map((value) => new Option(`${value.label} (${value.count})`, value.key)));
        select.value = active[entry.id] || '';

        select.addEventListener('change', () => {
          if (select.value) active[entry.id] = select.value;
          else delete active[entry.id];
          this.refreshTuneSearch();
        });

        wrapper.append(label, select);
        return wrapper;
      }));
    },

    activeFilterCount: function() {
      return Object.values(this.state.activeHeaderFilters || {}).filter(Boolean).length;
    },

    /** Re-runs the search, e.g. after the filters change. */
    refreshTuneSearch: function() {
      const tuneSearch = document.getElementById('tuneSearch');
      if (tuneSearch) tuneSearch.dispatchEvent(new Event('input', { bubbles: true }));
    },

    setFiltersOpen: function(open) {
      const panel = document.getElementById('tuneFilters');
      const toggle = document.getElementById('tuneFiltersToggle');
      if (panel) panel.classList.toggle('hidden', !open);
      if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    },

    updateFilterControls: function() {
      const count = this.activeFilterCount();
      const countEl = document.getElementById('tuneFilterCount');
      if (countEl) countEl.textContent = count ? String(count) : '';
      const reset = document.getElementById('resetTuneFilters');
      if (reset) reset.hidden = count === 0;
    },

    matchesHeaderFilters: function(tune) {
      const activeEntries = Object.entries(this.state.activeHeaderFilters || {}).filter(([, value]) => !!value);
      if (!activeEntries.length) return true;
      const facets = (tune && tune.facets) || {};
      return activeEntries.every(([id, key]) => (facets[id] || []).some(([value]) => value === key));
    },

    /** Keeps the search and filters in the page URL, so they survive reloads and can be shared. */
    syncSearchUrl: function() {
      try {
        const url = new URL(window.location.href);
        const query = (this.state.tuneSearchQuery || '').trim();
        if (query) url.searchParams.set('search', query); else url.searchParams.delete('search');
        const active = this.state.activeHeaderFilters || {};
        TUNE_FACETS.forEach((facet) => {
          if (active[facet.id]) url.searchParams.set(facet.id, active[facet.id]); else url.searchParams.delete(facet.id);
        });
        if (url.href !== window.location.href) history.replaceState(history.state, '', url);
      } catch (_) {}
    },

    getCollectionSlug: function() {
      const selectEl = document.getElementById('tuneSelect');
      if (selectEl && selectEl.dataset && selectEl.dataset.collection) {
        return selectEl.dataset.collection;
      }
      const container = document.querySelector('[data-abc-collection]');
      if (container) {
        const slug = container.getAttribute('data-abc-collection');
        if (slug) return slug;
      }
      return null;
    },

    persistSelectedTune: function(x) {
      const slug = this.getCollectionSlug();
      if (!slug) return;
      if (!this.collectionSelections) {
        this.collectionSelections = {};
      }
      if (x == null || x === '') {
        delete this.collectionSelections[slug];
      } else {
        this.collectionSelections[slug] = String(x);
      }
      this.persistState();
    },

    getTotalTranspose: function() {
      const semitoneShift = Number.isFinite(this.state.vt) ? this.state.vt : 0;
      const octaveShift = Number.isFinite(this.state.octaveShift) ? this.state.octaveShift : 0;
      return semitoneShift + (octaveShift * 12);
    },

    updateOctaveControls: function() {
      const shift = Number.isFinite(this.state.octaveShift) ? this.state.octaveShift : 0;
      const display = shift > 0 ? `+${shift}` : String(shift);
      const min = this.state.minOctaveShift;
      const max = this.state.maxOctaveShift;
      const disableDown = shift <= min;
      const disableUp = shift >= max;
      const octaveLabelEl = document.getElementById('octaveLabel');
      if (octaveLabelEl) octaveLabelEl.textContent = display;
      const octaveDownEl = document.getElementById('octaveDown');
      if (octaveDownEl) octaveDownEl.disabled = disableDown;
      const octaveUpEl = document.getElementById('octaveUp');
      if (octaveUpEl) octaveUpEl.disabled = disableUp;
      const shiftStr = String(shift);
      const octaveSelectEl = document.getElementById('octaveSelect');
      if (octaveSelectEl) {
        Array.from(octaveSelectEl.options).forEach(opt => {
          const optVal = Number(opt.value);
          if (Number.isFinite(optVal)) {
            opt.disabled = optVal < min || optVal > max;
          }
        });
        if (octaveSelectEl.value !== shiftStr) {
          octaveSelectEl.value = shiftStr;
        }
      }
    },

    init: async function(inputId, paperId) {
      const existingInput = document.getElementById(inputId);
      if (existingInput && existingInput.dataset && existingInput.dataset.abcViewerBound === '1') {
        // Already initialized for this DOM; avoid duplicating control bindings.
        return;
      }
      if (existingInput && existingInput.dataset) {
        existingInput.dataset.abcViewerBound = '1';
      }

      this.state.inputId = inputId;
      this.state.paperId = paperId;
      this.loadPersistedState();
      // Wire controls if present
      const q = (id) => document.getElementById(id);

      const bindCheck = (id, key, group) => {
        const el = q(id);
        if (!el) return;
        el.checked = !!this.state[group][key];
        el.addEventListener('change', () => {
          this.state[group][key] = !!el.checked;
          this.render();
        });
      };

      // Header toggles removed from web viewer

      const transposeInfo = q('transposeInfo');
      const down = q('transposeDown');
      const up = q('transposeUp');
      const renderBtn = q('renderBtn');
      if (down) down.addEventListener('click', () => { this.state.vt--; if (transposeInfo) transposeInfo.textContent = this.state.vt + ' st'; this.render(); });
      if (up) up.addEventListener('click', () => { this.state.vt++; if (transposeInfo) transposeInfo.textContent = this.state.vt + ' st'; this.render(); });
      if (renderBtn) renderBtn.addEventListener('click', () => this.render());

      // High / low harmony toggles: clicking the active one returns to the melody.
      const harmonyBtns = { high: q('harmonyHigh'), low: q('harmonyLow') };
      const syncHarmonyButtons = () => {
        Object.entries(harmonyBtns).forEach(([mode, btn]) => {
          if (btn) btn.setAttribute('aria-pressed', String(this.state.harmony === mode));
        });
      };
      Object.entries(harmonyBtns).forEach(([mode, btn]) => {
        if (!btn) return;
        btn.addEventListener('click', () => {
          this.state.harmony = this.state.harmony === mode ? 'none' : mode;
          syncHarmonyButtons();
          this.render();
        });
      });
      syncHarmonyButtons();

      const setOctaveShift = (value, { userInitiated = false, skipRender = false } = {}) => {
        const numeric = Number(value);
        if (!Number.isFinite(numeric)) return;
        const rounded = Math.round(numeric);
        const next = Math.min(this.state.maxOctaveShift, Math.max(this.state.minOctaveShift, rounded));
        if (next === this.state.octaveShift) {
          if (userInitiated && !this.state.octaveUserOverride) {
            this.state.octaveUserOverride = true;
            this.persistState();
          }
          return;
        }
        if (userInitiated) {
          this.state.octaveUserOverride = true;
        }
        this.state.octaveShift = next;
        this.persistState();
        this.updateOctaveControls();
        if (!skipRender) this.render();
      };
      const applyOctaveDelta = (delta) => {
        const current = Number.isFinite(this.state.octaveShift) ? this.state.octaveShift : 0;
        setOctaveShift(current + delta, { userInitiated: true });
      };
      const octaveDownBtn = q('octaveDown');
      const octaveUpBtn = q('octaveUp');
      if (octaveDownBtn) octaveDownBtn.addEventListener('click', () => applyOctaveDelta(-1));
      if (octaveUpBtn) octaveUpBtn.addEventListener('click', () => applyOctaveDelta(1));
      const octaveSelectEl = q('octaveSelect');
      if (octaveSelectEl) octaveSelectEl.addEventListener('change', evt => {
        const val = evt?.target?.value;
        setOctaveShift(val, { userInitiated: true });
      });
      this.updateOctaveControls();

      const clefSel = q('clefSelect');
      const syncClefSelectValues = () => {
        const val = normalizeClefMode(this.state.clef);
        if (clefSel) clefSel.value = val;
      };
      syncClefSelectValues();
      const handleClefChange = (evt) => {
        const val = normalizeClefMode(evt?.target?.value);
        this.state.clef = val;
        this.state.clefUserOverride = true;
        syncClefSelectValues();
        this.persistState();
        this.render();
      };
      if (clefSel) clefSel.addEventListener('change', handleClefChange);

      const layerSelectEls = [q('layerSelect')].filter(Boolean);
      const strip = q('stripChords');
      const syncLayerSelectValues = (value) => {
        layerSelectEls.forEach(sel => {
          if (sel && sel.value !== value) sel.value = value;
        });
      };
      const applyLayerDefaults = (layerValue, { skipRender = false } = {}) => {
        if (!this.state.clefUserOverride) {
          const currentClef = normalizeClefMode(this.state.clef);
          if (layerValue === 'bass' || layerValue === 'cello') {
            if (currentClef !== 'bass') this.state.clef = 'bass';
          } else if (layerValue === 'viola') {
            if (currentClef !== 'alto') this.state.clef = 'alto';
          } else if (currentClef === 'bass' || currentClef === 'alto') {
            this.state.clef = 'treble';
          }
        }
        if (!this.state.octaveUserOverride) {
          if (layerValue === 'bass') {
            setOctaveShift(-1, { userInitiated: false, skipRender });
          } else if (this.state.octaveShift !== 0) {
            setOctaveShift(0, { userInitiated: false, skipRender });
          }
        }
      };
      if (layerSelectEls.length) {
        const onLayerChange = (evt) => {
          const nextValue = evt?.target?.value || 'none';
          this.state.layer = nextValue;
          syncLayerSelectValues(nextValue);
          applyLayerDefaults(nextValue, { skipRender: true });
          syncClefSelectValues();
          this.persistState();
          this.render();
        };
        const initialLayer = (this.state.layer && this.instruments[this.state.layer]) ? this.state.layer : (layerSelectEls[0].value || 'none');
        this.state.layer = initialLayer;
        applyLayerDefaults(initialLayer, { skipRender: true });
        syncClefSelectValues();
        syncLayerSelectValues(initialLayer);
        layerSelectEls.forEach(sel => sel.addEventListener('change', onLayerChange));
      } else {
        this.state.layer = 'none';
      }
      if (strip) strip.addEventListener('change', () => { this.state.stripChordsForTabs = !!strip.checked; this.render(); });

      // Tune selection (only on collection pages)
      const input = q(this.state.inputId);
      if (input) {
        const tuneListMode = !!(input.dataset && input.dataset.tuneList);
        const loaded = tuneListMode ? await this.ensureTuneListLoaded() : await this.ensureCollectionLoaded();
        if (!loaded) return;
        if (!tuneListMode) {
          this.state.fullAbc = input.value || '';
          this.buildTuneIndex();
        }
        const initialQueryState = this.readInitialQueryState();
        this.state.activeHeaderFilters = { ...initialQueryState.filters };
        this.state.requestedVersion = initialQueryState.v ? { tune: initialQueryState.tune, version: initialQueryState.v } : null;
        this.renderHeaderFilters();
        const tuneSel = q('tuneSelect');
        if (tuneSel) {
          this.state.initialSearchQuery = initialQueryState.search || '';
          this.state.filteredTunes = this.state.tunes || [];
          this.populateTuneSelect(tuneSel, this.state.filteredTunes);
          const tuneSearch = q('tuneSearch');
          const tuneSearchStatus = q('tuneSearchStatus');
          const applyTuneSearch = async () => {
            const query = tuneSearch ? (tuneSearch.value || '') : '';
            this.state.tuneSearchQuery = query;
            if (query.trim()) {
              await this.ensureSearchIndexLoaded();
            }
            this.state.filteredTunes = this.filterTunes(query);
            this.populateTuneSelect(tuneSel, this.state.filteredTunes);

            const activeX = this.state.selectedX ? String(this.state.selectedX) : '';
            if (activeX && this.state.filteredTunes.some(t => String(t.x) === activeX)) {
              tuneSel.value = activeX;
            }

            this.updateTuneSearchStatus(tuneSearchStatus, query);
            this.renderSearchResults();
            this.updateFilterControls();
            this.syncSearchUrl();
            this.scheduleLibrarySearch(query, applyTuneSearch);
          };

          const slug = tuneSel.dataset ? tuneSel.dataset.collection : null;
          let requestedX = initialQueryState.tune || '';
          if (requestedX && initialQueryState.n !== '') {
            const hit = (this.state.tunes || []).find(t => String(t.ordinal) === initialQueryState.n && String(t.baseX) === requestedX);
            if (hit) requestedX = String(hit.x);
          }
          const storedX = slug && this.collectionSelections ? this.collectionSelections[slug] : null;
          if (tuneSearch && this.state.initialSearchQuery) {
            tuneSearch.value = this.state.initialSearchQuery;
          }
          if (this.activeFilterCount() > 0) this.setFiltersOpen(true);
          const filtersToggle = q('tuneFiltersToggle');
          if (filtersToggle) {
            filtersToggle.addEventListener('click', () => {
              this.setFiltersOpen(filtersToggle.getAttribute('aria-expanded') !== 'true');
            });
          }
          if (requestedX && (this.state.tunes || []).some(t => String(t.x) === String(requestedX))) {
            tuneSel.value = String(requestedX);
            this.selectTuneByX(requestedX);
          } else if (storedX && (this.state.tunes || []).some(t => String(t.x) === String(storedX))) {
            tuneSel.value = String(storedX);
            this.selectTuneByX(storedX);
          } else if ((this.state.tunes || []).length) {
            // No explicit or stored selection: default to the first tune instead of
            // silently rendering the whole collection while the picker still shows
            // its "Select a tune" placeholder - the two looked out of sync.
            const first = this.state.tunes[0];
            tuneSel.value = String(first.x);
            this.selectTuneByX(first.x);
          }

          const resultsList = q('tuneSearchResults');
          if (tuneSearch) {
            tuneSearch.addEventListener('focus', () => {
              if ((tuneSearch.value || '').trim()) {
                this.ensureSearchIndexLoaded();
              }
            });
            tuneSearch.addEventListener('input', () => { applyTuneSearch(); });
            tuneSearch.addEventListener('search', () => { applyTuneSearch(); });
            // Enter opens the best match; the down arrow moves into the results.
            tuneSearch.addEventListener('keydown', (event) => {
              const first = resultsList ? resultsList.querySelector('button, a') : null;
              if (!first) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                first.click();
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                first.focus();
              }
            });
          }
          if (resultsList) {
            resultsList.addEventListener('keydown', (event) => {
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
              const items = Array.from(resultsList.querySelectorAll('button, a'));
              const index = items.indexOf(document.activeElement);
              if (index < 0) return;
              event.preventDefault();
              const next = items[index + (event.key === 'ArrowDown' ? 1 : -1)];
              if (next) next.focus();
              else if (event.key === 'ArrowUp' && tuneSearch) tuneSearch.focus();
            });
          }
          const resetFilters = q('resetTuneFilters');
          if (resetFilters) {
            resetFilters.addEventListener('click', () => {
              this.state.activeHeaderFilters = {};
              this.renderHeaderFilters();
              applyTuneSearch();
            });
          }

          await applyTuneSearch();

          tuneSel.addEventListener('change', () => {
            const x = tuneSel.value;
            if (x && x.startsWith('jump:')) {
              this.navigateToSearchResult(x);
              return;
            }
            if (x && x.startsWith('lib:')) {
              window.location.assign(x.slice(4));
              return;
            }
            this.selectTuneByX(x);
          });
        }
        const prevBtn = q('prevTune');
        const nextBtn = q('nextTune');
        if (prevBtn) prevBtn.addEventListener('click', () => this.stepTune(-1));
        if (nextBtn) nextBtn.addEventListener('click', () => this.stepTune(1));
        const showFull = q('showFull');
        if (showFull) showFull.addEventListener('click', () => {
          input.value = this.state.fullAbc;
          this.state.selectedX = null;
          this.state.selectedIndex = -1;
          this.stop();
          this.render();
        });
      }

      // Playback buttons
      // Play/Stop controls (support either a toggle or separate buttons)
      const playToggle = q('playToggle');
      if (playToggle) {
        playToggle.addEventListener('click', () => {
          if (this.state.playbackPending) return;
          if (this.state.isPlaying) this.stop(); else this.play();
        });
        this.updatePlayButton();
      } else {
        const playBtn = q('playBtn');
        const stopBtn = q('stopBtn');
        if (playBtn) playBtn.addEventListener('click', () => this.play());
        if (stopBtn) stopBtn.addEventListener('click', () => this.stop());
      }

      const repeatToggle = q('repeatToggle');
      if (repeatToggle) {
        repeatToggle.addEventListener('click', () => {
          this.state.repeatPlayback = !this.state.repeatPlayback;
          this.persistState();
          this.updateRepeatButton();
        });
        this.updateRepeatButton();
      }

      // Playback mode toggle button
      const playbackModeToggle = q('playbackModeToggle');
      if (playbackModeToggle) {
        playbackModeToggle.addEventListener('click', () => {
          // Cycle through modes: mixed -> chords -> melody -> mixed
          const modes = ['mixed', 'chords', 'melody'];
          const currentIndex = modes.indexOf(this.state.playbackMode);
          const nextIndex = (currentIndex + 1) % modes.length;
          this.state.playbackMode = modes[nextIndex];
          this.updatePlaybackModeButton(playbackModeToggle);
        });
        this.updatePlaybackModeButton(playbackModeToggle);
      }

      // Highlight toggle wiring
      const highlightToggle = q('highlightToggle');
      if (highlightToggle) {
        // Initialize control state
        this.updateHighlightControl(highlightToggle, this.state.enableHighlight);
        highlightToggle.addEventListener('click', async () => {
          // Toggle state
          this.state.enableHighlight = !this.state.enableHighlight;
          this.updateHighlightControl(highlightToggle, this.state.enableHighlight);
          this.persistState();
          if (this.state.enableHighlight) {
            // If a visual object is available and playback is active, install timing
            try {
              // Clear transient highlights/cursor so timing begins from the first note
              try { this._clearTransientHighlights(); } catch(_) {}
              try { this._clearCursor(); } catch(_) {}
              const displayVObj = this.state.lastVisualObj || this.render(true);
              const timer = this.installTiming(displayVObj);
              if (timer && timer.start && this.state.isPlaying) timer.start(0);
            } catch (e) {
              console.warn('Failed to enable highlight timing:', e);
            }
          } else {
            // Disable timing and clear any highlights
            try { if (this.state.timer && this.state.timer.stop) this.state.timer.stop(); } catch(_) {}
            this.clearHighlight();
          }
        });
      }

      // Metronome toggle wiring
      const metToggleEl = q('metronomeToggle');
      const metDisplayEl = q('metronomeDisplay');
      if (metDisplayEl && !this.state.metronomeDisplayEl) {
        this.state.metronomeDisplayEl = metDisplayEl;
      }
      const updateMetLabel = () => {
        const enabled = !!this.state.metronomeEnabled;
        if (metToggleEl) {
          metToggleEl.textContent = enabled ? 'Metronome: On' : 'Metronome: Off';
          metToggleEl.setAttribute('aria-pressed', enabled ? 'true' : 'false');
          metToggleEl.classList.toggle('bg-blue-500/20', enabled);
          metToggleEl.classList.toggle('text-white', enabled);
          metToggleEl.classList.toggle('text-blue-200', !enabled);
        }
        if (!enabled) {
          this.clearMetronomeDisplay();
        } else if (!this.state.isPlaying && !this.state.isCountingIn) {
          this.updateMetronomeDisplay('Ready');
        }
      };
      if (metToggleEl) {
        updateMetLabel();
        metToggleEl.addEventListener('click', async () => {
          this.state.metronomeEnabled = !this.state.metronomeEnabled;
          this.persistState();
          if (!this.state.metronomeEnabled) {
            this.state.metronomeCountCancel = true;
            this.stopMetronomeLoop();
            this.clearMetronomeDisplay();
          } else {
            this.state.metronomeCountCancel = false;
            if (this.state.isPlaying) {
              await this.startMetronomeLoop(this.state.leadInEnabled);
            } else {
              this.updateMetronomeDisplay('Ready');
            }
          }
          updateMetLabel();
        });
      }

      const leadInToggleEl = q('leadInToggle');
      const updateLeadInUi = () => {
        const enabled = !!this.state.leadInEnabled;
        if (!leadInToggleEl) return;
        leadInToggleEl.textContent = enabled ? 'Lead-in: On' : 'Lead-in: Off';
        leadInToggleEl.setAttribute('aria-pressed', enabled ? 'true' : 'false');
        leadInToggleEl.classList.toggle('bg-indigo-500/20', enabled);
        leadInToggleEl.classList.toggle('text-white', enabled);
        leadInToggleEl.classList.toggle('text-indigo-200', !enabled);
      };
      if (leadInToggleEl) {
        updateLeadInUi();
        leadInToggleEl.addEventListener('click', () => {
          this.state.leadInEnabled = !this.state.leadInEnabled;
          if (!this.state.leadInEnabled) {
            this.state.metronomeCountCancel = true;
            if (this.state.isCountingIn) {
              this.state.isCountingIn = false;
              this.clearMetronomeDisplay();
            }
          }
          this.persistState();
          updateLeadInUi();
        });
      }

      // Tempo slider
      const tempoSlider = q('tempoSlider');
      const tempoLabel = q('tempoLabel');
      if (tempoSlider) {
        // Initialize from current ABC or default 120
        const parsedTempo = this.parseTempoFromAbc(input ? input.value : '');
        const bpmFromAbc = (parsedTempo && parsedTempo.bpm) || 120;
        this.state.currentTempo = bpmFromAbc;
        this.state.currentTempoUnit = (parsedTempo && parsedTempo.unit) || null;
        tempoSlider.value = String(bpmFromAbc);
        if (tempoLabel) tempoLabel.textContent = bpmFromAbc + ' BPM';
        const onTempoChange = async () => {
          const bpm = parseInt(tempoSlider.value, 10) || 120;
          this.state.currentTempo = bpm;
          if (tempoLabel) tempoLabel.textContent = bpm + ' BPM';
          // Update ABC Q: header in the editor to reflect tempo and re-render
          if (input) {
            input.value = this.setAbcTempo(input.value, bpm, this.state.currentTempoUnit);
            this.render();
          }
          // If currently playing, restart playback at the new tempo
          if (this.state.isPlaying) {
            try {
              await this.restartPlayback();
            } catch (_) {}
          }
        };
        tempoSlider.addEventListener('input', onTempoChange);
        tempoSlider.addEventListener('change', onTempoChange);
      }

      // Auto re-render on ABC text edits (debounced)
      if (input) {
        const schedule = () => {
          if (this.state._renderTimer) clearTimeout(this.state._renderTimer);
          this.state._renderTimer = setTimeout(() => {
            try {
              // Clean up excessive blank lines live to prevent parse issues
              input.value = this.normalizeAbc(input.value || '');
              this.render();
            } catch(_) {}
          }, 200);
        };
        input.addEventListener('input', schedule);
        input.addEventListener('change', schedule);
      }

      // Export controls
      const exportTuneBtn = q('exportTuneAbc');
      if (exportTuneBtn) exportTuneBtn.addEventListener('click', () => this.exportAbcCurrent());
      const exportFullBtn = q('exportFullAbc');
      if (exportFullBtn) exportFullBtn.addEventListener('click', () => this.exportAbcFull());
      document.querySelectorAll('[data-print-trigger]').forEach(btn => {
        btn.addEventListener('click', (ev) => {
          try { if (ev && typeof ev.preventDefault === 'function') ev.preventDefault(); } catch (_) {}
          this.printSheet();
        });
      });
      const exportPngBtn = q('exportPng');
      if (exportPngBtn) exportPngBtn.addEventListener('click', () => this.exportPng());
      const exportMidiBtn = q('exportMidi');
      if (exportMidiBtn) exportMidiBtn.addEventListener('click', () => this.exportMidi());

      // Expand / collapse the rendered music to fill the whole screen. The
      // auto-fit logic in render() keys off the paper box size and a
      // ResizeObserver re-renders on size change, so growing the pane to the
      // full viewport makes the engraving refit to that size automatically.
      try { this.wireExpandToggle(); } catch(_) {}

      // Inject responsive SVG styles for this paper
      try {
        let resp = document.getElementById('abc-responsive-style');
        if (!resp) {
          resp = document.createElement('style');
          resp.id = 'abc-responsive-style';
          document.head.appendChild(resp);
        }
        const pid = `#${paperId}`;
        resp.textContent = `${pid} svg{max-width:100% !important;width:100% !important;height:auto !important;display:block;}`;
      } catch(_) {}

      // Auto-render initially
      this.render();

      // Recompute when the available music viewport changes. abcjs's
      // responsive renderer gives #paper an aspect-ratio height based on the
      // generated SVG, so observing #paper itself creates a feedback loop:
      // rendering changes its height, which schedules another render. Observe
      // the stable scroll pane around it instead.
      try {
        const paperEl = document.getElementById(this.state.paperId);
        if (paperEl) {
          const paperViewport = paperEl.parentElement || paperEl;
          const ro = new ResizeObserver(() => {
            try { this.ensureResponsiveSvgs(); } catch(_) {}
            try { this.updatePaperHeight(); } catch(_) {}
            // Re-fit when the available paper box changes size — not just width.
            // The control panels above the music (tune picker, Search & Filters,
            // Playback & Controls) expand/collapse and the editor can be dragged,
            // all of which change the pane's HEIGHT. The auto-fit targets that
            // height, so without this the scale goes stale and the music no
            // longer fills (or overflows) the space. The observed viewport is
            // fixed by flexbox, so auto-fit's own renders don't retrigger it.
            try {
              const w = paperViewport.clientWidth || paperViewport.offsetWidth || 0;
              const h = paperViewport.clientHeight || paperViewport.offsetHeight || 0;
              if (this._lastPaperW == null) { this._lastPaperW = w; this._lastPaperH = h; }
              const dW = Math.abs(w - this._lastPaperW);
              const dH = Math.abs(h - this._lastPaperH);
              if (!this.state.isPlaying && (dW >= 24 || dH >= 24)) {
                this._lastPaperW = w; this._lastPaperH = h;
                if (this._roRenderTimer) clearTimeout(this._roRenderTimer);
                this._roRenderTimer = setTimeout(() => {
                  try { this._autoScale = 1; this.render(); } catch(_) {}
                }, 120);
              }
            } catch(_) {}
            try {
              // Never restart timing from 0 while playback is active.
              if (this.state.enableHighlight && !this.state.isPlaying) {
                try { if (this.state.timer && this.state.timer.stop) this.state.timer.stop(); } catch(_) {}
                const displayVObj = this.state.lastVisualObj || this.render(true);
                this.installTiming(displayVObj);
              }
            } catch(_) {}
          });
          ro.observe(paperViewport);
          // Keep a reference to avoid GC in some browsers
          this._resizeObserver = ro;
        }
      } catch(_) {}

      try {
        window.addEventListener('resize', () => {
          try { this.ensureResponsiveSvgs(); } catch(_) {}
          try { this.updatePaperHeight(); } catch(_) {}
          // Re-render so measures-per-line tracks the new column width.
          // Debounce to avoid thrashing while the user drags the window.
          try {
            const paperEl = document.getElementById(this.state.paperId);
            const w = paperEl ? (paperEl.clientWidth || paperEl.offsetWidth || 0) : 0;
            if (this._lastRenderWidth == null) this._lastRenderWidth = w;
            const widthDelta = Math.abs(w - this._lastRenderWidth);
            if (this._resizeRenderTimer) clearTimeout(this._resizeRenderTimer);
            if (!this.state.isPlaying && widthDelta >= 24) {
              this._resizeRenderTimer = setTimeout(() => {
                try { this._lastRenderWidth = w; this.render(); } catch(_) {}
              }, 150);
            }
          } catch(_) {}
          try {
            // Never restart timing from 0 while playback is active.
            if (this.state.enableHighlight && !this.state.isPlaying) {
              // Keep persistent highlights; just clear transient cursor/highlights
              try { if (this.state.timer && this.state.timer.stop) this.state.timer.stop(); } catch(_) {}
              try { this._clearTransientHighlights(); } catch(_) {}
              try { this._clearCursor(); } catch(_) {}
              const displayVObj = this.state.lastVisualObj || this.render(true);
              this.installTiming(displayVObj);
            }
          } catch(_) {}
        });
      } catch(_) {}

      // Render scale control wiring (if present)
      const scaleSlider = q('renderScale');
      const scaleLabel = q('renderScaleLabel');
      if (scaleSlider) {
        const setVal = () => {
          const v = parseInt(scaleSlider.value, 10) || 100;
          this.state.renderScale = v;
          if (scaleLabel) scaleLabel.textContent = `${v}%`;
          try { this.applyRenderScale(); } catch(_) {}
          // Reset auto-fit baseline so the rendering re-converges against the new target fraction.
          try { this._autoScale = 1; this.render(); } catch(_) {}
          try {
            // Never restart timing from 0 while playback is active.
            if (this.state.enableHighlight && !this.state.isPlaying) {
              try { if (this.state.timer && this.state.timer.stop) this.state.timer.stop(); } catch(_) {}
              const displayVObj = this.state.lastVisualObj || this.render(true);
              this.installTiming(displayVObj);
            }
          } catch(_) {}
        };
        scaleSlider.value = String(this.state.renderScale);
        if (scaleLabel) scaleLabel.textContent = `${this.state.renderScale}%`;
        scaleSlider.addEventListener('input', setVal);
        scaleSlider.addEventListener('change', setVal);
      }
      // Apply defaults on load
      this.setThemeColors(this.state.theme.bg, this.state.theme.fg);
      // Prepare hidden synth UI container for cursor control if needed
      try {
        let el = document.getElementById('abcjs-audio-hidden');
        if (!el) {
          el = document.createElement('div');
          el.id = 'abcjs-audio-hidden';
          // Keep in DOM but off-screen so SynthController can attach cleanly
          el.style.position = 'absolute';
          el.style.left = '-10000px';
          el.style.top = '-10000px';
          el.style.width = '0';
          el.style.height = '0';
          document.body.appendChild(el);
        }
        this.state.synthUiEl = el;
      } catch(_) {}
    },

    // Extract tunes by X: header
    buildTuneIndex: function() {
      const text = this.state.fullAbc || '';
      const lines = text.split(/\r?\n/);
      const tunes = [];
      let current = null;
      let ordinal = 0;
      const pushCurrent = () => {
        if (current) {
          current.abc = current.lines.join('\n');
          current.headers = this.extractHeaderMetadata(current.lines);
          tunes.push(this.prepareSearchTune(current));
        }
      };
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const mX = line.match(/^X:\s*(\d+)/);
        if (mX) {
          pushCurrent();
          current = { x: mX[1], baseX: mX[1], ordinal: ordinal++, title: 'Untitled', titles: [], lines: [ line ], headers: {} };
          continue;
        }
        if (!current) continue;
        if (/^T:\s*(.+)/.test(line)) {
          const mT = line.match(/^T:\s*(.+)/);
          if (mT) {
            const tuneTitle = mT[1].trim();
            if (tuneTitle) {
              current.titles.push(tuneTitle);
              if (current.title === 'Untitled') current.title = tuneTitle;
            }
          }
        }
        current.lines.push(line);
      }
      pushCurrent();
      // Many collections reuse X numbers. The picker selects tunes by x, so later repeats get
      // a unique key ("12.2") while baseX keeps the number from the file.
      const seenX = {};
      tunes.forEach((tune) => {
        const count = (seenX[tune.baseX] = (seenX[tune.baseX] || 0) + 1);
        if (count > 1) tune.x = `${tune.baseX}.${count}`;
      });
      const normalizeSortTitle = (title) => {
        const trimmed = (title || '').trim();
        const stripped = trimmed.replace(/^(?:the|an|a)\s+/i, '');
        return (stripped || trimmed).toLocaleLowerCase();
      };
      tunes.sort((a, b) => {
        const titleA = normalizeSortTitle(a.title);
        const titleB = normalizeSortTitle(b.title);
        if (titleA < titleB) return -1;
        if (titleA > titleB) return 1;
        const xA = Number(a.x) || 0;
        const xB = Number(b.x) || 0;
        return xA - xB;
      });
      this.state.tunes = tunes;
      this.state.filteredTunes = tunes;
      return tunes;
    },

    populateTuneSelect: function(selectEl, tunesOverride) {
      const tunes = Array.isArray(tunesOverride) ? tunesOverride : (this.state.tunes || []);
      const desiredValue = this.state.selectedX ? String(this.state.selectedX) : String(selectEl.value || '');
      selectEl.innerHTML = '';
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = tunes.length ? 'Select a tune' : 'No matching tunes';
      selectEl.appendChild(ph);
      tunes.forEach(t => {
        const opt = document.createElement('option');
        opt.value = String(t.x);
        opt.textContent = t.isCrossCollectionResult
          ? `${t.title} (${t.collectionTitle}${t.versions > 1 ? `, ${t.versions} versions` : ''})`
          : t.versions && t.versions.length > 1 ? `${t.menuLabel || t.title} (${t.versions.length} versions)` : `${t.menuLabel || t.title}`;
        selectEl.appendChild(opt);
      });

      if (desiredValue && tunes.some(t => String(t.x) === desiredValue)) {
        selectEl.value = desiredValue;
        return;
      }

      const slug = selectEl.dataset ? selectEl.dataset.collection : null;
      const stored = slug && this.collectionSelections ? this.collectionSelections[slug] : null;
      if (stored && tunes.some(t => String(t.x) === String(stored))) {
        selectEl.value = String(stored);
      } else {
        selectEl.value = '';
      }
    },

    filterTunes: function(text) {
      const library = window.JamBuddyLibrary;
      const query = library.parseQuery(text);
      const currentSlug = this.getCollectionSlug();
      const ranked = (tunes, byNumber) => {
        const hits = [];
        tunes.forEach((tune, order) => {
          if (!tune || !this.matchesHeaderFilters(tune)) return;
          const match = !query ? [0]
            : byNumber && String(tune.baseX) === query.text ? [0]
            : library.rank(tune.search || [], tune.cores, query);
          if (match) hits.push([match[0], order, tune]);
        });
        // Best matches first; ties keep the collection's alphabetical order.
        return hits.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , tune]) => tune);
      };
      // A number finds that X: number in this collection too.
      const localMatches = ranked(this.state.tunes || [], query && /^\d+$/.test(query.text));
      if (!query) return localMatches;
      const listGenre = this.state.tuneList ? this.state.tuneList.genre : null;
      // Other collections: one result per title in each (the link searches that collection).
      const remoteGroups = new Map();
      ranked(listGenre ? [] : (this.state.crossCollectionTunes || []).filter((tune) => tune.collectionSlug !== currentSlug))
        .forEach((tune) => {
          const group = `${tune.collectionSlug}|${(tune.cores || [])[0] || tune.title}`;
          const seen = remoteGroups.get(group);
          if (seen) seen.versions += 1;
          else remoteGroups.set(group, { ...tune, x: `jump:${tune.collectionSlug}:${tune.x}`, isCrossCollectionResult: true, versions: 1 });
        });
      const remoteMatches = [...remoteGroups.values()];
      const results = this.state.libraryResults;
      const libraryMatches = results && results.signature === this.librarySignature(text)
        ? results.results.filter((tune) => tune.genre !== listGenre).map((tune) => ({
          title: tune.title,
          collectionTitle: `Library · ${tune.genreName}`,
          versions: tune.versions || 1,
          x: `lib:${tune.href}`,
          isCrossCollectionResult: true,
          isLibraryResult: true
        }))
        : [];
      return [...localMatches, ...remoteMatches, ...libraryMatches];
    },

    /** Type and key filters for the tune library search, or null when another filter is active:
     *  the library only knows tunes' types and keys. */
    libraryFilters: function() {
      const active = this.state.activeHeaderFilters || {};
      if (TUNE_FACETS.some((facet) => !facet.library && active[facet.id])) return null;
      return { type: active.type || '', key: active.key || '' };
    },

    /** Identifies a tune library search; null when there's nothing to search for. */
    librarySignature: function(text) {
      const library = window.JamBuddyLibrary;
      const query = library && library.parseQuery(text);
      const filters = this.libraryFilters();
      return query && filters ? `${query.text}|${filters.type}|${filters.key}` : null;
    },

    /** Searches the tune library after typing pauses, then re-applies the search with its matches. */
    scheduleLibrarySearch: function(text, reapply) {
      const signature = this.librarySignature(text);
      clearTimeout(this.state.librarySearchTimer);
      if (!signature || (this.state.libraryResults && this.state.libraryResults.signature === signature)) {
        this.state.libraryPending = false;
        return;
      }
      this.state.libraryPending = true;
      const { type, key } = this.libraryFilters();
      this.state.librarySearchTimer = setTimeout(() => {
        window.JamBuddyLibrary.search(text, { limit: 50, type, key })
          .then((found) => ({ signature, results: found.results }))
          .catch(() => ({ signature, results: [] }))
          .then((result) => {
            // Typing or filters moved on; a newer search is scheduled.
            if (this.librarySignature(this.state.tuneSearchQuery) !== signature) return;
            this.state.libraryResults = result;
            this.state.libraryPending = false;
            reapply();
          });
      }, 300);
    },

    updateTuneSearchStatus: function(statusEl, text) {
      if (!statusEl) return;
      const query = (text || '').trim();
      const filtered = this.state.filteredTunes || [];
      const total = (this.state.tunes || []).length;
      const libraryCount = filtered.filter((tune) => tune && tune.isLibraryResult).length;
      const otherCount = filtered.filter((tune) => tune && tune.isCrossCollectionResult).length - libraryCount;
      const localCount = filtered.length - otherCount - libraryCount;
      if (!query) {
        statusEl.textContent = `${localCount} of ${total} tunes match the filters`;
        return;
      }
      const libraryNote = this.state.libraryPending ? 'searching the library…'
        : !this.libraryFilters() ? 'library not searched with these filters'
        : `${libraryCount}${libraryCount >= 50 ? '+' : ''} in the library`;
      statusEl.textContent = [`${localCount} here`, this.state.tuneList ? '' : `${otherCount} in other collections`, libraryNote]
        .filter(Boolean).join(' · ');
    },

    /** Lists the search results under the search box, so they don't hide in the tune menu. */
    renderSearchResults: function() {
      const panel = document.getElementById('tuneSearchPanel');
      const list = document.getElementById('tuneSearchResults');
      if (!panel || !list) return;
      const active = !!(this.state.tuneSearchQuery || '').trim() || this.activeFilterCount() > 0;
      panel.classList.toggle('hidden', !active);
      if (!active) {
        list.replaceChildren();
        return;
      }
      const filtered = this.state.filteredTunes || [];
      const items = filtered.slice(0, RESULTS_SHOWN).map((tune) => {
        const local = !tune.isCrossCollectionResult;
        const item = document.createElement('li');
        const el = document.createElement(local ? 'button' : 'a');
        el.className = 'flex w-full min-w-0 items-baseline gap-2 px-2 py-1 text-left hover:bg-gray-800 focus:bg-gray-800 focus:outline-none';
        if (local) {
          el.type = 'button';
          el.dataset.x = String(tune.x);
          el.addEventListener('click', () => this.selectTuneByX(tune.x));
        } else {
          el.href = tune.isLibraryResult ? tune.x.slice(4) : this.searchResultHref(tune.x);
        }
        const title = document.createElement('span');
        title.className = 'min-w-0 flex-1 truncate text-blue-200';
        title.textContent = tune.title;
        const meta = document.createElement('span');
        meta.className = 'max-w-[55%] shrink-0 truncate text-xs text-gray-500';
        const facets = tune.facets || {};
        const type = (facets.type || [])[0];
        meta.textContent = local
          ? [type && type[0] !== 'other' ? type[1] : '', ((facets.key || [])[0] || [])[1]].filter(Boolean).join(' · ')
          : `${tune.collectionTitle}${tune.versions > 1 ? ` · ${tune.versions} versions` : ''}`;
        el.append(title, meta);
        item.append(el);
        return item;
      });
      if (filtered.length > RESULTS_SHOWN) {
        const more = document.createElement('li');
        more.className = 'px-2 py-1 text-xs text-gray-500';
        more.textContent = `${filtered.length - RESULTS_SHOWN} more in the tune menu`;
        items.push(more);
      }
      list.replaceChildren(...items);
      this.markSelectedResult();
    },

    markSelectedResult: function() {
      const list = document.getElementById('tuneSearchResults');
      if (!list) return;
      const selected = this.state.selectedX == null ? '' : String(this.state.selectedX);
      list.querySelectorAll('button[data-x]').forEach((button) => {
        const current = button.dataset.x === selected;
        button.classList.toggle('bg-gray-700', current);
        if (current) button.setAttribute('aria-current', 'true'); else button.removeAttribute('aria-current');
      });
    },

    searchResultHref: function(value) {
      const match = String(value || '').match(/^jump:([^:]+):(.+)$/);
      if (!match) return '';
      const [, slug, x] = match;
      const params = new URLSearchParams();
      params.set('tune', x);
      const query = (this.state.tuneSearchQuery || '').trim();
      if (query) params.set('search', query);
      return `${this.getTunePath(slug)}?${params.toString()}`;
    },

    navigateToSearchResult: function(value) {
      const target = this.searchResultHref(value);
      if (target) window.location.assign(target);
    },

    selectTuneByX: function(x) {
      const input = document.getElementById(this.state.inputId);
      if (!input) return;
      if (!x) {
        input.value = this.state.fullAbc;
        this.state.selectedX = null;
        this.state.selectedIndex = -1;
        this.stop();
        this.render();
        this.persistSelectedTune(null);
        return;
      }
      const idx = (this.state.tunes || []).findIndex(t => String(t.x) === String(x));
      if (idx >= 0) {
        const hit = this.state.tunes[idx];
        // All-tunes collections fetch a tune's version before showing it.
        if (hit.versions && !hit.abc) {
          const requested = this.state.requestedVersion;
          this.state.requestedVersion = null;
          this.state.selectedX = hit.x;
          this.state.selectedIndex = idx;
          this.showTuneVersion(hit, requested && requested.tune === String(hit.x) ? requested.version : null);
          return;
        }
        this.state.versionRequest = null;
        this.state.selectedX = hit.x;
        this.state.selectedIndex = idx;
        const selectEl = document.getElementById('tuneSelect');
        if (selectEl) selectEl.value = String(hit.x);
        input.value = this.ensureKeyHeader(this.normalizeAbc(hit.abc));
        // Update tempo slider from selected tune
        const tempoSlider = document.getElementById('tempoSlider');
        const tempoLabel = document.getElementById('tempoLabel');
        const parsedTempo = this.parseTempoFromAbc(hit.abc);
        const bpmFromAbc = (parsedTempo && parsedTempo.bpm) || this.state.currentTempo || 120;
        const unitFromAbc = (parsedTempo && parsedTempo.unit) || null;
        this.state.currentTempo = bpmFromAbc;
        this.state.currentTempoUnit = unitFromAbc;
        if (tempoSlider) tempoSlider.value = String(bpmFromAbc);
        if (tempoLabel) tempoLabel.textContent = bpmFromAbc + ' BPM';
        // Ensure ABC has Q header to match slider value for clarity, preserving explicit unit if present
        input.value = this.setAbcTempo(input.value, bpmFromAbc, unitFromAbc);
        this.stop();
        this.render();
        this.persistSelectedTune(hit.x);
        this.markSelectedResult();
        if (hit.versions) {
          this.state.fullAbc = hit.abc;
          this.renderVersionPicker(hit);
          this.syncTuneUrl(hit);
        }
      }
    },

    stepTune: function(delta) {
      const sel = document.getElementById('tuneSelect');
      if (!sel) return;
      const tunes = this.state.tunes || [];
      if (!tunes.length) return;
      let idx = this.state.selectedIndex;
      if (idx < 0) idx = 0;
      idx += delta;
      if (idx < 0) idx = 0;
      if (idx >= tunes.length) idx = tunes.length - 1;
      const x = tunes[idx]?.x;
      if (x != null) {
        sel.value = String(x);
        this.selectTuneByX(x);
      }
    },

    parseTempoFromAbc: function(abc) {
      if (!abc) return null;
      const lines = abc.split(/\r?\n/);
      for (const line of lines) {
        if (!/^Q:\s*/.test(line)) continue;
        // Match forms like Q:1/4=120, Q:C=120, Q:120, or Q: Allegro=120
        // 1) explicit unit with equals
        let m = line.match(/^Q:\s*([^=\s]+)\s*=\s*(\d+)/);
        if (m) {
          const unit = m[1];
          const bpm = parseInt(m[2], 10);
          return { bpm, unit };
        }
        // 2) unitless numeric bpm
        m = line.match(/^Q:\s*(\d+)/);
        if (m) {
          const bpm = parseInt(m[1], 10);
          return { bpm, unit: null };
        }
        // 3) text then =number, keep no unit
        m = line.match(/=(\d+)/);
        if (m) {
          const bpm = parseInt(m[1], 10);
          return { bpm, unit: null };
        }
      }
      return null;
    },

    setAbcTempo: function(abc, bpm, unit) {
      if (!abc) return '';
      // Remove existing Q: lines including trailing newline
      let text = abc.replace(/^[ \t]*Q:\s*.*(?:\r?\n)?/gm, '');
      // Insert Q: after first K: line if present, else prepend
      const kMatch = text.match(/^(K:[^\n\r]*)/m);
      if (kMatch) {
        const kLine = kMatch[0];
        text = text.replace(kLine, kLine + `\nQ:${unit ? `${unit}=` : ''}${bpm}`);
      } else {
        text = `Q:${unit ? `${unit}=` : ''}${bpm}\n` + text;
      }
      // Normalize spacing and remove any leftover blank after K:
      text = text.replace(/^[ \t]+$/gm, '')
                 .replace(/(?:\r?\n)[ \t]*(?:\r?\n)+/g, '\n\n')
                 .replace(/^(K:[^\n\r]*)(?:\r?\n)[ \t]*(?:\r?\n)/m, '$1\n');
      return text;
    },

    getActiveAbcText: function() {
      const input = document.getElementById(this.state.inputId);
      return input ? (input.value || '') : '';
    },

    getBeatsPerMeasureFromAbc: function(abc) {
      if (!abc) return null;
      const m = abc.match(/^M:\s*([^\r\n]+)/m);
      if (!m) return null;
      const raw = m[1].trim();
      if (!raw) return null;
      if (raw === 'C') return 4;
      if (raw === 'C|') return 2;
      const frac = raw.match(/^(\d+)\s*\/\s*(\d+)/);
      if (frac) {
        const num = parseInt(frac[1], 10);
        const den = parseInt(frac[2], 10);
        if (Number.isFinite(num) && num > 0 && Number.isFinite(den) && den > 0) return num;
      }
      const asInt = parseInt(raw, 10);
      return Number.isFinite(asInt) && asInt > 0 ? asInt : null;
    },

    getActiveBeatsPerMeasure: function() {
      const beats = this.getBeatsPerMeasureFromAbc(this.getActiveAbcText());
      return beats || 4;
    },

    delay: function(ms) {
      return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms || 0)));
    },

    updateMetronomeDisplay: function(message) {
      const el = this.state.metronomeDisplayEl;
      if (!el) return;
      if (!message) {
        el.textContent = '';
        el.classList.remove('opacity-100');
        el.classList.add('opacity-60');
        return;
      }
      el.textContent = message;
      el.classList.add('opacity-100');
      el.classList.remove('opacity-60');
    },

    clearMetronomeDisplay: function() {
      this.updateMetronomeDisplay('');
    },

    playMetronomeClick: async function(strong, ctx) {
      try {
        const ac = ctx || await this.ensureAudioContext();
        const now = ac.currentTime + 0.003;
        const osc = ac.createOscillator();
        const gain = ac.createGain();
        const peak = strong ? 0.22 : 0.14;
        const freq = strong ? 1760 : 1320;
        osc.type = 'square';
        osc.frequency.setValueAtTime(freq, now);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(peak, now + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
        osc.connect(gain);
        gain.connect(ac.destination);
        osc.start(now);
        osc.stop(now + 0.2);
      } catch (err) {
        console.warn('Metronome click failed:', err);
      }
    },

    startMetronomeLoop: async function(skipImmediate) {
      try { this.stopMetronomeLoop(); } catch (_) {}
      if (!this.state.metronomeEnabled || this.state.isCountingIn) return;
      const tempo = this.state.currentTempo || 120;
      if (!tempo || !isFinite(tempo) || tempo <= 0) return;
      const interval = 60000 / tempo;
      const beatsPerMeasure = this.getActiveBeatsPerMeasure();
      const ac = await this.ensureAudioContext();
      this.state.metronomeBeat = skipImmediate ? 1 : 0;
      const fireBeat = () => {
        if (!this.state.metronomeEnabled || this.state.isCountingIn) {
          this.stopMetronomeLoop();
          return;
        }
        this.state.metronomeBeat = (this.state.metronomeBeat % beatsPerMeasure) + 1;
        const isStrong = this.state.metronomeBeat === 1;
        this.playMetronomeClick(isStrong, ac);
        this.updateMetronomeDisplay(`Beat ${this.state.metronomeBeat}`);
      };
      if (!skipImmediate) fireBeat();
      this.state.metronomeTimer = setInterval(fireBeat, interval);
    },

    stopMetronomeLoop: function() {
      if (this.state.metronomeTimer) {
        try { clearInterval(this.state.metronomeTimer); } catch (_) {}
        this.state.metronomeTimer = null;
      }
      this.state.metronomeBeat = 0;
    },

    performCountIn: async function() {
      if (!this.state.leadInEnabled) return true;
      const tempo = this.state.currentTempo || 120;
      if (!tempo || !isFinite(tempo) || tempo <= 0) return true;
      const beats = this.getActiveBeatsPerMeasure();
      const interval = 60000 / tempo;
      const ac = await this.ensureAudioContext();
      this.state.isCountingIn = true;
      this.state.metronomeCountCancel = false;
      this.state.metronomeBeat = 0;
      for (let i = beats; i >= 1; i--) {
        if (this.state.metronomeCountCancel) {
          this.state.isCountingIn = false;
          this.clearMetronomeDisplay();
          return false;
        }
        this.updateMetronomeDisplay(`Count-in: ${i}`);
        this.playMetronomeClick(i === beats, ac);
        await this.delay(interval);
      }
      if (this.state.metronomeCountCancel) {
        this.state.isCountingIn = false;
        this.clearMetronomeDisplay();
        return false;
      }
      this.updateMetronomeDisplay('Go!');
      await this.delay(Math.min(interval / 3, 200));
      this.state.isCountingIn = false;
      if (this.state.metronomeEnabled) {
        this.updateMetronomeDisplay('Beat 1');
      } else {
        this.clearMetronomeDisplay();
      }
      return true;
    },

    getProgramForPlaybackMode: function() {
      switch (this.state.playbackMode) {
        case 'chords': return 24; // Acoustic Guitar
        case 'melody': return 40; // Violin
        case 'mixed':
        default: return 0; // Piano
      }
    },

    filterAbcForPlaybackMode: function(abcText) {
      switch (this.state.playbackMode) {
        case 'chords':
          // Keep header lines (like X:, T:, K:, Q:, etc.) and chord quotes, but replace melody notes with rests
          return this._filterChordsOnly(abcText);
        case 'melody':
          // Remove quoted chord symbols from music lines, keep headers
          return this._filterMelodyOnly(abcText);
        case 'mixed':
        default:
          return abcText;
      }
    },

    // Helper used by filterAbcForPlaybackMode
    _filterChordsOnly: function(abcContent) {
      const lines = (abcContent || '').split('\n');
      const out = [];
      for (let line of lines) {
        // Preserve header lines (capital-letter key:value)
        if (/^[A-Z]:/.test(line)) {
          out.push(line);
          continue;
        }
        let filteredLine = '';
        let inQuote = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') {
            inQuote = !inQuote;
            filteredLine += ch;
          } else if (inQuote) {
            // keep chord text
            filteredLine += ch;
          } else {
            // Outside quotes: replace note letters with rests, keep other characters
            if (/[A-Ga-g]/.test(ch)) {
              filteredLine += 'z';
            } else {
              filteredLine += ch;
            }
          }
        }
        out.push(filteredLine);
      }
      return out.join('\n');
    },

    _filterMelodyOnly: function(abcContent) {
      const lines = (abcContent || '').split('\n');
      const out = [];
      for (let line of lines) {
        if (/^[A-Z]:/.test(line)) { out.push(line); continue; }
        let filteredLine = '';
        let inQuote = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') { inQuote = !inQuote; continue; }
          if (!inQuote) filteredLine += ch;
          // skip characters inside quotes
        }
        out.push(filteredLine);
      }
      return out.join('\n');
    },

    setPlaybackMode: function(mode) {
      this.state.playbackMode = mode;
      // If currently playing, restart playback with new mode
      if (this.state.isPlaying) {
        this.restartPlayback().catch(e => console.error('Failed to restart playback with new mode:', e));
      }
    },

    // Playback API
    ensureAudioContext: async function() {
      if (this.state.audioContext) return this.state.audioContext;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) throw new Error('WebAudio not supported');
      this.state.audioContext = new Ctx();
      await this.state.audioContext.resume();
      return this.state.audioContext;
    },

    ensureSynth: async function(visualObj) {
      const ac = await this.ensureAudioContext();
      if (this.state.synth) {
        try { this.state.synth.stop(); } catch(_) {}
        this.state.synth = null;
      }
      const synth = new ABCJS.synth.CreateSynth();
      // Local soundfont path relative to site root (keep as originally working in your deploy)
      const soundFont = function(filename) {
        return 'abcjs/soundfonts/FluidR3_GM/acoustic_grand_piano-mp3/' + filename;
      };
      await synth.init({
        visualObj,
        audioContext: ac,
        options: {
          soundFont,
          program: this.getProgramForPlaybackMode(),
          midiTranspose: this.getTotalTranspose(),
          gain: 0.7,
          // Apply playback mode settings
          chordsOff: this.state.playbackMode === 'melody',  // Disable chords for melody-only
          voicesOff: this.state.playbackMode === 'chords'   // Disable melody voices for chords-only
        }
      });
      await synth.prime();
      this.state.synth = synth;
      return synth;
    },

    play: async function() {
      if (this.state.playbackPending || this.state.isPlaying) return;
      this.state.playbackPending = true;
      this.updatePlayButton();
      try {
        if (!window.ABCJS?.synth) throw new Error('abcjs synth not available');
        const wantsMetronome = !!this.state.metronomeEnabled;
        const wantsLeadIn = !!this.state.leadInEnabled;
        this.state.metronomeCountCancel = false;
        if (wantsLeadIn) {
          if (!this.state.isPlaying) {
            this.state.isPlaying = true;
            this.updatePlayButton();
          }
          this.state.metronomeCountCancel = false;
          const proceed = await this.performCountIn();
          if (!proceed) {
            this.state.isPlaying = false;
            this.state.playbackPending = false;
            this.updatePlayButton();
            return;
          }
        } else if (wantsMetronome && !this.state.isPlaying && !this.state.isCountingIn) {
          this.updateMetronomeDisplay('Ready');
        }
        this.stopMetronomeLoop();
        // Bump a play session id so any stale async callbacks from previous
        // runs won't clear highlights after the user stops playback.
        this.state.playSession = (this.state.playSession || 0) + 1;
        const __playSession = this.state.playSession;
        // Ensure a visible DOM-attached visual object exists and use that same
        // object for both synth playback and timing/highlights to keep them in sync.
        let displayVObj = this.state.lastVisualObj || null;
        if (!displayVObj) {
          try { this.render(); } catch(_) {}
          displayVObj = this.state.lastVisualObj || null;
        }
        if (!displayVObj) throw new Error('render failed');
        // Default path: our CreateSynth, optional TimingCallbacks
        await this.ensureSynth(displayVObj);
        // Always install timing callbacks so the playback cursor can autoscroll
        // the pane; note highlighting itself is still gated by enableHighlight
        // inside the callback.
        {
          // Ensure a DOM-attached visual object is available for timing callbacks.
          try {
            if (!this.state.lastVisualObj) {
              try { this.render(); } catch(_) {}
            }
          } catch(_) {}
          // Ensure transient highlights/cursor are cleared so timing begins at the first note consistently.
          try { this._clearTransientHighlights(); } catch(_) {}
          try { this._clearCursor(); } catch(_) {}
          if (!this.state.enableHighlight) this.clearHighlight();
          // Prefer the visible display visual object.
          const useDisplay = this.state.lastVisualObj || displayVObj;
          let timer = this.installTiming(useDisplay);
          // Defensive retry if needed
          if (!timer) {
            try { this.render(); } catch(_) {}
            try { timer = this.installTiming(this.state.lastVisualObj || useDisplay); } catch(_) { timer = null; }
          }
          if (timer && timer.start) timer.start(0);
        }
        // Clear any previous finish polling/timeouts
        if (this.state.playFinishTimer) { try { clearTimeout(this.state.playFinishTimer); } catch(_) {} this.state.playFinishTimer = null; }
        if (this.state.finishTimeout) { try { clearTimeout(this.state.finishTimeout); } catch(_) {} this.state.finishTimeout = null; }
        const startResult = this.state.synth.start();
        if (this.state.metronomeEnabled) {
          await this.startMetronomeLoop(this.state.leadInEnabled);
        } else {
          this.clearMetronomeDisplay();
        }
        this.state.isPlaying = true;
        this.state.playbackPending = false;
        this.updatePlayButton();
        // Reapply render scaling after playback starts
        try { this.applyRenderScale(); } catch(_) {}
        // Duration-based watchdog
        try {
          const d = Number(this.state.synth && this.state.synth.duration);
          if (d && isFinite(d) && d > 0) {
            this.state.finishTimeout = setTimeout(() => {
              this.finishPlayback(__playSession);
            }, Math.ceil(d * 1000) + 250);
          }
        } catch(_) {}
        // Handle playback finish to toggle Stop -> Play automatically
        if (startResult && typeof startResult.then === 'function') {
          startResult.then(() => {
            this.finishPlayback(__playSession);
          }).catch(() => {
            this.finishPlayback(__playSession);
          });
        } else {
          // Fallback: poll isRunning if no promise
          const poll = () => {
            try {
              if (this.state.playSession !== __playSession) { this.state.playFinishTimer = null; return; }
              if (!this.state.synth || !this.state.synth.isRunning) {
                if (this.state.playSession !== __playSession) { this.state.playFinishTimer = null; return; }
                this.finishPlayback(__playSession);
                return;
              }
            } catch(_) {}
            this.state.playFinishTimer = setTimeout(poll, 500);
          };
          this.state.playFinishTimer = setTimeout(poll, 500);
        }
      } catch (e) {
        console.error('Play failed:', e);
        this.stopMetronomeLoop();
        if (!this.state.isCountingIn) this.clearMetronomeDisplay();
        this.state.isPlaying = false;
        this.state.playbackPending = false;
        this.updatePlayButton();
        alert('Playback failed. Ensure soundfonts exist under /abcjs/soundfonts/FluidR3_GM/acoustic_grand_piano-mp3/.');
      }
    },

    stop: function() {
      if (this.state.playbackPending && !this.state.isPlaying) {
        this.state.metronomeCountCancel = true;
      }
      this.state.metronomeCountCancel = true;
      this.stopMetronomeLoop();
      if (!this.state.isCountingIn) this.clearMetronomeDisplay();
      this.state.isCountingIn = false;
      try { if (this.state.synth) this.state.synth.stop(); } catch(_) {}
      try { if (this.state.synthControl) this.state.synthControl.stop(); } catch(_) {}
      if (this.state.playFinishTimer) { try { clearTimeout(this.state.playFinishTimer); } catch(_) {} this.state.playFinishTimer = null; }
      if (this.state.timer && this.state.timer.stop) { try { this.state.timer.stop(); } catch(_) {} }
      // Clear transient timer highlights and cursor artifacts so the next
      // play installs fresh timing highlights from the start.
      // Invalidate any pending async finish handlers
      try { this.state.playSession = (this.state.playSession || 0) + 1; } catch(_) {}
      try { this._clearTransientHighlights(); } catch(_) {}
      try { this._clearCursor(); } catch(_) {}
      try { this.state.timer = null; } catch(_) {}
      if (this.state.finishTimeout) { try { clearTimeout(this.state.finishTimeout); } catch(_) {} this.state.finishTimeout = null; }
      this.state.isPlaying = false;
      this.state.playbackPending = false;
      this.updatePlayButton();
    },

    finishPlayback: function(playSession) {
      if (typeof playSession === 'number' && this.state.playSession !== playSession) return;
      if (this.state.repeatPlayback) {
        this.restartPlayback().catch((error) => {
          console.error('Repeat playback failed:', error);
          this.state.isPlaying = false;
          this.state.playbackPending = false;
          this.updatePlayButton();
          this.stopMetronomeLoop();
          this.clearMetronomeDisplay();
        });
        return;
      }
      this.state.isPlaying = false;
      this.state.playbackPending = false;
      this.updatePlayButton();
      if (this.state.timer && this.state.timer.stop) this.state.timer.stop();
      this.clearHighlight();
      try { this._clearCursor(); } catch(_) {}
      this.stopMetronomeLoop();
      this.clearMetronomeDisplay();
      if (this.state.finishTimeout) { try { clearTimeout(this.state.finishTimeout); } catch(_) {} this.state.finishTimeout = null; }
      if (this.state.playFinishTimer) { try { clearTimeout(this.state.playFinishTimer); } catch(_) {} this.state.playFinishTimer = null; }
    },

    restartPlayback: async function() {
      if (this.state.playbackPending) return;
      this.state.playbackPending = true;
      this.updatePlayButton();
      try {
        this.stopMetronomeLoop();
        let displayVObj = this.state.lastVisualObj || null;
        if (!displayVObj) {
          try { this.render(); } catch(_) {}
          displayVObj = this.state.lastVisualObj || null;
        }
        if (!displayVObj) throw new Error('render failed');
        await this.ensureSynth(displayVObj);
        // Always install timing so the cursor can autoscroll; highlighting is
        // gated inside the callback by enableHighlight.
        {
          // Ensure DOM-attached visualObj exists for highlight callbacks
          if (!this.state.lastVisualObj) { try { this.render(); } catch(_) {} }
          try { this._clearTransientHighlights(); } catch(_) {}
          try { this._clearCursor(); } catch(_) {}
          if (!this.state.enableHighlight) this.clearHighlight();
          const useDisplay = this.state.lastVisualObj || displayVObj;
          let timer = this.installTiming(useDisplay);
          if (!timer) {
            try { this.render(); } catch(_) {}
            try { timer = this.installTiming(this.state.lastVisualObj || useDisplay); } catch(_) { timer = null; }
          }
          if (timer && timer.start) timer.start(0);
        }
        if (this.state.playFinishTimer) { try { clearTimeout(this.state.playFinishTimer); } catch(_) {} this.state.playFinishTimer = null; }
        if (this.state.finishTimeout) { try { clearTimeout(this.state.finishTimeout); } catch(_) {} this.state.finishTimeout = null; }
        const startResult = this.state.synth.start();
        if (this.state.metronomeEnabled) {
          await this.startMetronomeLoop(true);
        } else {
          this.clearMetronomeDisplay();
        }
        this.state.isPlaying = true;
        this.state.playbackPending = false;
        this.updatePlayButton();
        try { this.applyRenderScale(); } catch(_) {}
        try {
          const d = Number(this.state.synth && this.state.synth.duration);
          if (d && isFinite(d) && d > 0) {
            this.state.finishTimeout = setTimeout(() => {
              this.finishPlayback(this.state.playSession);
            }, Math.ceil(d * 1000) + 250);
          }
        } catch(_) {}
        if (startResult && typeof startResult.then === 'function') {
          startResult.then(() => {
            this.finishPlayback(this.state.playSession);
          }).catch(() => {
            this.finishPlayback(this.state.playSession);
          });
        } else {
          const poll = () => {
            try {
              if (!this.state.synth || !this.state.synth.isRunning) {
                this.finishPlayback(this.state.playSession);
                return;
              }
            } catch(_) {}
            this.state.playFinishTimer = setTimeout(poll, 500);
          };
          this.state.playFinishTimer = setTimeout(poll, 500);
        }
      } catch (e) {
        console.error('Restart playback failed:', e);
        this.stopMetronomeLoop();
        this.clearMetronomeDisplay();
        this.state.playbackPending = false;
        this.updatePlayButton();
      }
    },

    // Inline SVG icons for the icon-only transport buttons.
    _icons: {
      play: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"></path></svg>',
      stop: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="1.5"></rect></svg>',
      repeat: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="17 1 21 5 17 9"></polyline><path d="M3 11V9a4 4 0 0 1 4-4h14"></path><polyline points="7 23 3 19 7 15"></polyline><path d="M21 13v2a4 4 0 0 1-4 4H3"></path></svg>'
    },

    updatePlayButton: function() {
      const btn = document.getElementById('playToggle');
      if (!btn) return;
      // Icon lives in its own child span so this can swap just the icon
      // without wiping out the sibling visible-text label.
      const iconEl = document.getElementById('playToggleIcon') || btn;
      const labelEl = document.getElementById('playToggleLabel');
      btn.disabled = !!this.state.playbackPending;
      btn.classList.toggle('opacity-70', !!this.state.playbackPending);
      btn.classList.toggle('cursor-wait', !!this.state.playbackPending);
      const setBtn = (icon, label) => {
        if (iconEl.innerHTML !== icon) iconEl.innerHTML = icon;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        if (labelEl) labelEl.textContent = label;
      };
      if (this.state.playbackPending && !this.state.isPlaying) {
        setBtn(this._icons.play, 'Starting…');
        btn.classList.remove('bg-red-600');
        btn.classList.add('bg-green-600', 'hover:bg-green-500');
      } else if (this.state.isPlaying) {
        setBtn(this._icons.stop, 'Stop');
        btn.classList.remove('bg-green-600', 'hover:bg-green-500');
        btn.classList.add('bg-red-600');
      } else {
        setBtn(this._icons.play, 'Play');
        btn.classList.remove('bg-red-600');
        btn.classList.add('bg-green-600', 'hover:bg-green-500');
      }
    },

    updateRepeatButton: function() {
      const btn = document.getElementById('repeatToggle');
      if (!btn) return;
      const iconEl = document.getElementById('repeatToggleIcon') || btn;
      const active = !!this.state.repeatPlayback;
      if (iconEl.innerHTML !== this._icons.repeat) iconEl.innerHTML = this._icons.repeat;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.setAttribute('aria-label', active ? 'Repeat full tune on' : 'Repeat full tune off');
      btn.title = active ? 'Repeat full tune on' : 'Repeat full tune off';
      btn.classList.toggle('bg-blue-600', active);
      btn.classList.toggle('hover:bg-blue-500', active);
      btn.classList.toggle('bg-gray-700', !active);
      btn.classList.toggle('hover:bg-gray-600', !active);
      btn.classList.add('text-white');
    },

    updateHighlightControl: function(btn, enabled) {
      if (!btn) return;
      const active = !!enabled;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.textContent = active ? 'Highlight notes: On' : 'Highlight notes: Off';
      btn.classList.toggle('bg-amber-500', active);
      btn.classList.toggle('text-black', active);
      btn.classList.toggle('text-amber-400', !active);
    },
    updatePlaybackModeButton: function(btn) {
      if (!btn) return;
      const modes = {
        mixed: { icon: '🎵', text: 'Mixed', title: 'Playback Mode: Chords + Melody' },
        chords: { icon: '🎹', text: 'Chords', title: 'Playback Mode: Chords Only' },
        melody: { icon: '🎶', text: 'Melody', title: 'Playback Mode: Melody Only' }
      };
      const mode = modes[this.state.playbackMode] || modes.mixed;
      btn.textContent = `${mode.icon} ${mode.text}`;
      btn.title = mode.title;
    },

    // Theme API
    setThemeColors: function(background, foreground) {
      try {
        this.state.theme = { bg: background || '#ffffff', fg: foreground || '#000000' };
        // Paper background color
        const paper = document.getElementById(this.state.paperId);
        if (paper) paper.style.backgroundColor = this.state.theme.bg;
        // Inject/update a style element for svg colors
        let styleEl = document.getElementById('abc-theme-style');
        if (!styleEl) {
          styleEl = document.createElement('style');
          styleEl.id = 'abc-theme-style';
          document.head.appendChild(styleEl);
        }
        const fg = this.state.theme.fg;
        // Broadly cover all common ABCJS drawing primitives and classes
        const pid = `#${this.state.paperId}`;
        styleEl.textContent = [
          `${pid} svg{ color:${fg} !important; }`,
          `${pid} svg text{fill:${fg} !important;}`,
          `${pid} svg .abcjs-chord, ${pid} svg .abcjs-annotation, ${pid} svg .abcjs-voice-name, ${pid} svg .abcjs-tempo {fill:${fg} !important;}`,
          `${pid} svg path, ${pid} svg line, ${pid} svg rect, ${pid} svg circle, ${pid} svg ellipse {stroke:${fg} !important;}`,
          `${pid} svg polygon, ${pid} svg polyline {stroke:${fg} !important; fill:${fg} !important;}`,
          `${pid} svg path {fill:${fg} !important;}`,
          `${pid} svg use {stroke:${fg} !important; fill:${fg} !important;}`,
          // Ensure musical glyphs render with desired ink color
          `${pid} svg .abcjs-note, ${pid} svg .abcjs-notehead, ${pid} svg .abcjs-rest, ${pid} svg .abcjs-beam-elem, ${pid} svg .abcjs-slur, ${pid} svg .abcjs-tie, ${pid} svg .abcjs-accidental, ${pid} svg .abcjs-keysig, ${pid} svg .abcjs-timesig, ${pid} svg .abcjs-clef, ${pid} svg .abcjs-bar, ${pid} svg .abcjs-staff, ${pid} svg .abcjs-ledger {stroke:${fg} !important; fill:${fg} !important;}`,
          // Keep abcjs built-in timing highlight visible over theme overrides.
          `${pid} svg .abcjs-highlight, ${pid} svg .abcjs-highlight * {stroke:#f59e0b !important; fill:#f59e0b !important;}`,
          `${pid} svg .abcjs-cursor, ${pid} svg .abcjs-cursor * {stroke:#f59e0b !important; fill:#f59e0b !important;}`,
          // abcjs rangeHighlight() applies this class by default.
          `${pid} svg .abcjs-note_selected, ${pid} svg .abcjs-note_selected * {stroke:#f59e0b !important; fill:#f59e0b !important;}`
        ].join("\n");

        // Also set inline on the current SVG to defeat any cached styles
        this.applyThemeInline();
      } catch (e) { console.warn('setThemeColors failed', e); }
    },

    applyThemeInline: function() {
      try {
        const fg = this.state.theme.fg || '#000000';
        const svg = document.querySelector('#' + this.state.paperId + ' svg');
        if (!svg) return;
        svg.style.color = fg;
        // Text-like elements
        svg.querySelectorAll('text, .abcjs-chord, .abcjs-annotation, .abcjs-voice-name, .abcjs-tempo').forEach(t => t.setAttribute('fill', fg));
        // Stroke primitives
        svg.querySelectorAll('path,line,rect,circle,ellipse,polygon,polyline,use').forEach(el => el.setAttribute('stroke', fg));
        svg.querySelectorAll('path,polygon,polyline,use').forEach(el => el.setAttribute('fill', fg));
        // Musical glyph classes that may need fill as well
        svg.querySelectorAll('.abcjs-note, .abcjs-notehead, .abcjs-rest, .abcjs-beam-elem, .abcjs-slur, .abcjs-tie, .abcjs-accidental, .abcjs-keysig, .abcjs-timesig, .abcjs-clef, .abcjs-bar, .abcjs-staff, .abcjs-ledger')
          .forEach(el => { el.setAttribute('stroke', fg); el.setAttribute('fill', fg); });
      } catch (e) { /* no-op */ }
    },

    normalizeAbc: function(abc) {
      if (!abc) return '';
      let t = abc;
      t = t.replace(/;\s*\|\|/g, ':||');
      return t;
    },

    ensureKeyHeader: function(abc) {
      if (!abc) return '';
      if (/^K:\s*/m.test(abc)) return abc;
      const lines = abc.split(/\r?\n/);
      // Insert K:C after L: if present, else after M:, else after Q:, else after X:/T:.
      let insertAt = -1;
      for (let i = 0; i < lines.length; i++) {
        if (/^L:\s*/.test(lines[i])) { insertAt = i + 1; break; }
      }
      if (insertAt < 0) {
        for (let i = 0; i < lines.length; i++) {
          if (/^M:\s*/.test(lines[i])) { insertAt = i + 1; break; }
        }
      }
      if (insertAt < 0) {
        for (let i = 0; i < lines.length; i++) {
          if (/^Q:\s*/.test(lines[i])) { insertAt = i + 1; break; }
        }
      }
      if (insertAt < 0) {
        for (let i = 0; i < lines.length; i++) {
          if (/^(X|T):\s*/.test(lines[i])) insertAt = i + 1;
        }
      }
      if (insertAt < 0) insertAt = 0;
      lines.splice(insertAt, 0, 'K:C');
      return lines.join('\n');
    },

    filterHeaders: function(abc) {
      // Header visibility toggles removed from web viewer — return ABC unchanged
      return abc || '';
    },

    simplifyForTab: function(abc) {
      let s = abc || '';
      if (this.state.stripChordsForTabs) s = s.replace(/"[^\"]*"/g, '');
      // Keep first M: and L: only
      const lines = s.split('\n');
      let seenM = false, seenL = false;
      const out = [];
      for (const line of lines) {
        if (/^M:/.test(line)) {
          if (seenM) continue; seenM = true;
        }
        if (/^L:/.test(line)) {
          if (seenL) continue; seenL = true;
        }
        out.push(line);
      }
      return out.join('\n');
    },

    // Insert explicit line breaks into the tune body every `perLine` bars.
    // abcjs 6.4.4's `wrap` option can't be used with a tablature layer (it
    // silently discards the tab staff), and without `wrap` abcjs does no
    // automatic line-breaking at all — a tab tune would render as one fixed
    // width block that never reflows to the screen. abcjs *does* honour
    // explicit source line breaks alongside tablature, so for the tab layer we
    // control wrapping here instead. Falls back to the input unchanged for
    // anything we can't safely re-bar (multi-voice, lyrics, inline directives).
    rewrapForTab: function(abc, perLine) {
      try {
        const n = Math.max(1, perLine | 0);
        const lines = (abc || '').split('\n');
        let kIdx = -1;
        for (let i = 0; i < lines.length; i++) {
          if (/^K:/.test(lines[i].trimStart())) { kIdx = i; break; }
        }
        if (kIdx < 0) return abc;
        const head = lines.slice(0, kIdx + 1);
        const bodyLines = lines.slice(kIdx + 1);
        const isPlainMusic = (l) => {
          const t = l.trimStart();
          if (t === '') return true;
          if (/^%/.test(t)) return false;         // comment / %% directive
          if (/^[A-Za-z]:/.test(t)) return false; // V:/w:/K:/etc. field line
          return true;
        };
        if (!bodyLines.every(isPlainMusic)) return abc;
        const stream = bodyLines.join(' ').replace(/\s+/g, ' ').trim();
        if (!stream) return abc;
        // Split into measures, respecting "..." chord text and [...] so a bar
        // inside them isn't treated as a measure boundary.
        const measures = [];
        let cur = '', inStr = false, depth = 0;
        for (let i = 0; i < stream.length; i++) {
          const c = stream[i];
          cur += c;
          if (c === '"') inStr = !inStr;
          else if (!inStr && c === '[') depth++;
          else if (!inStr && c === ']') depth = Math.max(0, depth - 1);
          else if (!inStr && depth === 0 && c === '|') {
            // Absorb trailing barline decorations (|] :| || etc.) into the bar.
            while (i + 1 < stream.length && /[\]|:]/.test(stream[i + 1])) cur += stream[++i];
            measures.push(cur.trim());
            cur = '';
          }
        }
        if (cur.trim()) measures.push(cur.trim());
        // Merge note-less fragments (e.g. a leading "|:") into the next bar so a
        // wrapped line never begins with a bare barline.
        const hasNote = (m) => /[A-Ga-gz]/.test(m.replace(/"[^"]*"/g, ''));
        const merged = [];
        for (let i = 0; i < measures.length; i++) {
          if (!hasNote(measures[i]) && i + 1 < measures.length) {
            measures[i + 1] = measures[i] + ' ' + measures[i + 1];
            continue;
          }
          merged.push(measures[i]);
        }
        const outBody = [];
        for (let i = 0; i < merged.length; i += n) outBody.push(merged.slice(i, i + n).join(' '));
        return head.concat(outBody).join('\n');
      } catch (_) {
        return abc;
      }
    },

    render: function(returnVisualObj, forPlayback) {
      try {
        if (!global.ABCJS || !ABCJS.renderAbc) return;
        const input = document.getElementById(this.state.inputId);
        const paperEl = document.getElementById(this.state.paperId);
        this.updateOctaveControls();
        if (!input || !paperEl) return;
        paperEl.innerHTML = '';
        // NEW: reset cursor state because the node was just removed
        try { this.state._cursorBallInit = false; this.state.cursorBallEl = null; } catch(_) {}
        try {
          paperEl.style.position = paperEl.style.position || 'relative';
          paperEl.style.display = paperEl.style.display || 'flex';
          paperEl.style.flexDirection = paperEl.style.flexDirection || 'column';
          paperEl.style.height = '100%';
        } catch(_) {}
        // Clear any previous transient highlight/cursor state on new render
        try { this._clearTransientHighlights(); } catch(_) {}
        // If this is a visible DOM render (not a playback-only render) and
        // playback was active, stop now and restart after rendering so the
        // playback always begins from the first note on SVG changes.
        const wasPlaying = !!this.state.isPlaying;
        if (!forPlayback && wasPlaying) {
          try { this.stop(); } catch(_) {}
          this._restartAfterRender = true;
        }
        const raw = input.value || 'X:1\nT:Example\nM:4/4\nL:1/8\nK:C\nCDEF GABc|';
        const norm = this.ensureKeyHeader(this.normalizeAbc(raw));
        const filtered = applyHarmony(this.filterHeaders(norm), this.state.harmony);
        const clefMode = normalizeClefMode(this.state.clef);
        const clefAdjusted = applyClefOverride(filtered, clefMode);
        const playbackFiltered = forPlayback ? this.filterAbcForPlaybackMode(clefAdjusted) : clefAdjusted;

        // Build render options; when a tablature layer is chosen, render staff + tab together in one pass
  const hasTab = this.state.layer && this.state.layer !== 'none';
  const tabSpec = hasTab ? this.instruments[this.state.layer] : null;
  const paperWidth = Math.max(paperEl.clientWidth || paperEl.offsetWidth || 740, 320);
  // Reset the auto-fit baseline whenever the musical content (or anything that
  // changes its layout) changes, so each distinct tune measures from a fresh
  // scale of 1.0 instead of inheriting the previous tune's zoom. Skipped while
  // an auto-fit pass is iterating (the key is unchanged then anyway).
  const fitKey = [this.state.clef, this.getTotalTranspose(), this.state.layer, this.state.renderScale, Math.round(paperWidth / 40), (input.value || '')].join('|');
  if (fitKey !== this._fitKey && !this._autoFitIter) { this._fitKey = fitKey; this._autoScale = 1; }
  // Auto-fit scale: grow short tunes to fill spare vertical room, and shrink
  // tall tunes so the whole tune fits on screen rather than being cut off.
  const autoScale = Math.max(0.5, Math.min(2.5, this._autoScale || 1));
  const effectiveStaffWidth = Math.max(320, Math.round(paperWidth / autoScale));
  // Scale measures per line with the *effective* staff width so wide columns
  // aren't rendered tall and skinny.
  // A phone in fullscreen is tall and narrow. Keeping the desktop minimum of
  // four measures per line leaves short tunes occupying only the top half of
  // the display, and changing abcjs's scale cannot fix that while the SVG is
  // constrained to the viewport width. Allow more staff rows there so the
  // vertical auto-fit can actually use the full screen.
  const minMeasuresPerLine = this.state.isFullscreen && paperWidth < 640 ? 3 : 4;
  const measuresPerLine = Math.max(minMeasuresPerLine, Math.min(12, Math.round(effectiveStaffWidth / 160)));
  const totalTranspose = this.getTotalTranspose();
  const baseOpts = { responsive: 'resize', staffwidth: effectiveStaffWidth, scale: autoScale, add_classes: true, visualTranspose: totalTranspose, selectionColor: '#f59e0b' };
  // abcjs 6.4.4 silently drops the `tablature` layout whenever the `wrap`
  // option is also present, so only enable measure-wrapping when no tab layer
  // is active. With a tab layer, let abcjs lay the staff+tab out unwrapped.
  if (!hasTab) baseOpts.wrap = { preferredMeasuresPerLine: measuresPerLine };
  const renderOpts = hasTab && tabSpec ? { ...baseOpts, tablature: [tabSpec] } : baseOpts;

        // Render the visible paper from the unmodified (display) ABC so playback filtering does not affect rendering
        let abcForDisplay = (hasTab && this.state.stripChordsForTabs) ? this.simplifyForTab(clefAdjusted) : clefAdjusted;
        // For the tab layer, wrap lines in the source (see rewrapForTab) since
        // abcjs's `wrap` option is unavailable alongside tablature.
        if (hasTab && tabSpec) abcForDisplay = this.rewrapForTab(abcForDisplay, measuresPerLine);
        const vDisplay = ABCJS.renderAbc(this.state.paperId, abcForDisplay, renderOpts);
        this.state.lastVisualObj = vDisplay && vDisplay[0];
        // If caller wants a visual object for playback, build it from the playback-filtered ABC but do not replace the visible rendering
        if (returnVisualObj && forPlayback) {
          try {
            const abcForPlayback = (hasTab && this.state.stripChordsForTabs) ? this.simplifyForTab(playbackFiltered) : playbackFiltered;
            // Use a non-DOM container ("*") to obtain a visual object suitable for the synth/midi without touching the page
            const vPlayback = ABCJS.renderAbc("*", abcForPlayback, renderOpts);
            return vPlayback && vPlayback[0];
          } catch (e) {
            // Fall back to the display visual object if playback-specific render fails
            console.warn('Playback visual render failed, falling back to display visualObj', e);
            return this.state.lastVisualObj;
          }
        }
        try { this.updateKeyLabel(playbackFiltered); } catch(_) {}
        try { this.applyThemeInline(); } catch(_) {}
        try { this.applyHeaderVisibilityToSvg?.(); } catch(_) {}
        try { this.ensureResponsiveSvgs(); } catch(_) {}
        try { this.updatePaperHeight(); } catch(_) {}

        // Auto-fit: if the rendered SVG doesn't fill the available vertical
        // space, bump abcjs's scale and re-render once so the music grows to
        // fill the column. Guarded against recursion and capped to avoid
        // extreme zoom on very short tunes.
        // On narrow (mobile) screens, skip the fit-to-height pass so the tune
        // renders at its natural width-based scale and a long tune overflows
        // the scrollable pane (letting the playback cursor autoscroll). The
        // fullscreen overlay still fits-to-screen on any width.
        const fitToHeight = ((global.innerWidth || 0) >= 640) || !!this.state.isFullscreen;
        if (!returnVisualObj && !forPlayback && fitToHeight) {
          try {
            const svg = paperEl.querySelector('svg');
            if (svg) {
              const vb = svg.viewBox && svg.viewBox.baseVal;
              const svgW = (vb && vb.width) || svg.clientWidth || paperWidth;
              const svgH = (vb && vb.height) || svg.clientHeight || 1;
              // SVG is CSS-scaled to paperWidth; its displayed height keeps aspect.
              const displayedHeight = paperWidth * (svgH / Math.max(1, svgW));
              const userPct = Math.max(20, Math.min(100, Number(this.state.renderScale || 100))) / 100;
              // Aim slightly under the container (0.96) so discrete system
              // reflow can't overshoot and clip the last staff line.
              // Fit against the scroll pane, not #paper. With abcjs's
              // responsive mode #paper's height is derived from the SVG, so
              // using it as the target makes the result influence the next
              // fit calculation and can oscillate forever. Subtract the
              // pane's padding to get its actual content area.
              const paperViewport = paperEl.parentElement;
              let availableHeight = paperEl.clientHeight || 600;
              if (paperViewport) {
                const viewportStyle = global.getComputedStyle ? global.getComputedStyle(paperViewport) : null;
                const paddingY = viewportStyle
                  ? (parseFloat(viewportStyle.paddingTop) || 0) + (parseFloat(viewportStyle.paddingBottom) || 0)
                  : 0;
                availableHeight = Math.max(0, (paperViewport.clientHeight || 0) - paddingY) || availableHeight;
              }
              const targetHeight = Math.max(160, availableHeight * userPct * 0.96);
              const fillRatio = targetHeight / Math.max(1, displayedHeight);
              // Grow short tunes to fill; shrink tall tunes so the whole tune
              // fits on screen instead of being cut off.
              const desired = Math.max(0.5, Math.min(2.5, autoScale * fillRatio));
              const iter = this._autoFitIter || 0;
              // Reflowing measures-per-line is non-linear and discrete, so a
              // single correction rarely lands. Converge over a few passes.
              if (iter < 4 && Math.abs(desired - autoScale) / Math.max(0.01, autoScale) > 0.04) {
                this._autoScale = desired;
                this._autoFitIter = iter + 1;
                try { this.render(); } finally { this._autoFitIter = 0; }
                return;
              }
            }
          } catch (_) { /* no-op */ }
        }

        if (returnVisualObj) return this.state.lastVisualObj;
        // If we stopped playback at the beginning of render because the SVG
        // changed, restart playback now so it begins from the first note.
        if (this._restartAfterRender) {
          this._restartAfterRender = false;
          try { this.play(); } catch(_) {}
        }
      } catch (e) {
        console.error('ABC render failed:', e);
      }
    }
  };

  // --- Playback cursor/highlight helpers ---
  Viewer.clearHighlight = function() {
    try {
      // Prefer native engraver clear if available
      if (this.state.lastVisualObj && this.state.lastVisualObj.rangeHighlight) {
        try { this.state.lastVisualObj.rangeHighlight(0, 0); } catch(_) {}
      }
      try { if (this.state.cursorBallEl) this.state.cursorBallEl.style.opacity = '0'; } catch(_) {}
      (this.state.highlighted || []).forEach(el => {
        try {
          // Restore previous inline styles (important) and presentation attrs
          if (el && el.dataset) {
            if (el.dataset.prevStyleFill !== undefined) {
              const v = el.dataset.prevStyleFill;
              if (v) el.style.setProperty('fill', v);
              else el.style.removeProperty('fill');
              delete el.dataset.prevStyleFill;
            } else {
              el.style.removeProperty('fill');
            }
            if (el.dataset.prevStyleStroke !== undefined) {
              const v = el.dataset.prevStyleStroke;
              if (v) el.style.setProperty('stroke', v);
              else el.style.removeProperty('stroke');
              delete el.dataset.prevStyleStroke;
            } else {
              el.style.removeProperty('stroke');
            }
            if (el.dataset.prevFill !== undefined) {
              if (el.dataset.prevFill === '__unset__') el.removeAttribute('fill');
              else el.setAttribute('fill', el.dataset.prevFill);
              delete el.dataset.prevFill;
            }
            if (el.dataset.prevStroke !== undefined) {
              if (el.dataset.prevStroke === '__unset__') el.removeAttribute('stroke');
              else el.setAttribute('stroke', el.dataset.prevStroke);
              delete el.dataset.prevStroke;
            }
          }
          el?.classList?.remove('abc-current-note');
        } catch(_) {}
      });
    } catch(_) {}
    this.state.highlighted = [];
    try {
      if (this._highlightUnlockTimer) { try { clearTimeout(this._highlightUnlockTimer); } catch(_) {} this._highlightUnlockTimer = null; }
    } catch(_) {}
  };

  // Clear only the transient cursor artifacts (cursor bar and timing state)
  Viewer._clearCursor = function() {
    try {
      if (this.state.timer && this.state.timer.stop) {
        try { this.state.timer.stop(); } catch(_) {}
      }
    } catch(_) {}
    try { if (this.state.cursorBallEl) this.state.cursorBallEl.style.opacity = '0'; } catch(_) {}
    // NEW: ensure stale references don't block re-creation
    try { this.state._cursorBallInit = false; this.state.cursorBallEl = null; } catch(_) {}
    try {
      if (this._highlightUnlockTimer) { try { clearTimeout(this._highlightUnlockTimer); } catch(_) {} this._highlightUnlockTimer = null; }
    } catch(_) {}
  };

  // Apply transient timer-driven highlights (do not modify persistent highlights)
  Viewer._applyTransientHighlights = function(elems) {
    try {
      // Clear any previous transient highlights first
      this._clearTransientHighlights();
    } catch(_) {}
    try {
      this.state.timerHighlighted = [];
      const highlightFill = '#f59e0b';
      const targets = new Set();
      elems.forEach(el => {
        if (!el) return;
        targets.add(el);
        try {
          if (el.querySelectorAll) {
            el.querySelectorAll('path,polygon,polyline,use,ellipse,circle,rect,line,text').forEach(node => targets.add(node));
          }
        } catch(_) {}
      });
      targets.forEach(el => {
        if (!el) return;
        try {
          if (el.dataset) {
            // Save previous inline styles and presentation attrs
            const prevStyleFill = el.style.getPropertyValue('fill');
            const prevStyleStroke = el.style.getPropertyValue('stroke');
            if (prevStyleFill !== undefined) el.dataset.prevStyleFill = prevStyleFill;
            if (prevStyleStroke !== undefined) el.dataset.prevStyleStroke = prevStyleStroke;
            el.dataset.prevFill = el.getAttribute('fill') ?? '__unset__';
            el.dataset.prevStroke = el.getAttribute('stroke') ?? '__unset__';
          }
          el.classList && el.classList.add('abc-current-note');
          // Critical: inline style with !important to beat theme CSS
          el.style.setProperty('fill', highlightFill, 'important');
          el.style.setProperty('stroke', highlightFill, 'important');
          this.state.timerHighlighted.push(el);
        } catch(_) {}
      });
    } catch(_) {}
  };

  Viewer._clearTransientHighlights = function() {
    try {
      (this.state.timerHighlighted || []).forEach(el => {
        try {
          if (!el) return;
          // Restore inline styles (or remove if none)
          if (el.dataset && el.dataset.prevStyleFill !== undefined) {
            const v = el.dataset.prevStyleFill;
            if (v) el.style.setProperty('fill', v);
            else el.style.removeProperty('fill');
            delete el.dataset.prevStyleFill;
          } else {
            el.style.removeProperty('fill');
          }
          if (el.dataset && el.dataset.prevStyleStroke !== undefined) {
            const v = el.dataset.prevStyleStroke;
            if (v) el.style.setProperty('stroke', v);
            else el.style.removeProperty('stroke');
            delete el.dataset.prevStyleStroke;
          } else {
            el.style.removeProperty('stroke');
          }
          // Restore presentation attributes
          if (el.dataset) {
            if (el.dataset.prevFill !== undefined) {
              if (el.dataset.prevFill === '__unset__') el.removeAttribute('fill');
              else el.setAttribute('fill', el.dataset.prevFill);
              delete el.dataset.prevFill;
            }
            if (el.dataset.prevStroke !== undefined) {
              if (el.dataset.prevStroke === '__unset__') el.removeAttribute('stroke');
              else el.setAttribute('stroke', el.dataset.prevStroke);
              delete el.dataset.prevStroke;
            }
          }
          el?.classList?.remove('abc-current-note');
        } catch(_) {}
      });
    } catch(_) {}
    this.state.timerHighlighted = [];
  };

  // Scroll the music pane so the currently-playing note stays in view.
  Viewer._followPlaybackCursor = function(ev) {
    try {
      const paper = document.getElementById(this.state.paperId);
      if (!paper) return;
      const pane = paper.parentElement;
      if (!pane) return;
      // Nothing to do unless the music overflows its scroll container.
      if (pane.scrollHeight <= pane.clientHeight + 4) return;
      // Find a representative DOM node for this timing event.
      let node = null;
      const visit = (entry) => {
        if (node || !entry) return;
        if (Array.isArray(entry)) { entry.forEach(visit); return; }
        if (entry.nodeType === 1) { node = entry; return; }
        if (entry.elemset && entry.elemset.length) { visit(entry.elemset); return; }
        if (entry.svgEl && entry.svgEl.nodeType === 1) { node = entry.svgEl; return; }
      };
      if (ev && ev.elements) visit(ev.elements);
      if (!node) node = paper.querySelector('.abcjs-note_selected, .abc-current-note');
      if (!node || !node.getBoundingClientRect) return;
      const nr = node.getBoundingClientRect();
      const pr = pane.getBoundingClientRect();
      if (!pr.height) return;
      const margin = pr.height * 0.25;
      // Only scroll when the note drifts out of the comfortable middle band.
      if (nr.top < pr.top + margin || nr.bottom > pr.bottom - margin) {
        const target = pane.scrollTop + (nr.top - pr.top) - pr.height * 0.35;
        const max = pane.scrollHeight - pane.clientHeight;
        pane.scrollTo({ top: Math.max(0, Math.min(max, target)), behavior: 'smooth' });
      }
    } catch (_) { /* no-op */ }
  };

  Viewer.installTiming = function(vObj) {
    try {
      if (!vObj || !ABCJS) return null;
      if (!ABCJS.TimingCallbacks) { console.warn('ABCJS.TimingCallbacks not available in this build; skipping note highlight'); return null; }
      // Clean up any previous timer/highlights — do NOT remove persistent
      // user-selected highlights here. Only stop the timer and clear
      // transient cursor/highlight artifacts so persistent selections stay.
      if (this.state.timer && this.state.timer.stop) {
        try { this.state.timer.stop(); } catch(_) {}
      }
      try { this._clearTransientHighlights(); } catch(_) {}
      try { this._clearCursor(); } catch(_) {}
      // Let ABCJS use the tempo from the ABC (Q: header) directly to respect units
      const timer = new ABCJS.TimingCallbacks(vObj, {
        qpm: undefined,
        beatSubdivisions: 2,
        eventCallback: (ev) => {
          // End of tune sends null
          if (!ev) {
            try { this.clearHighlight(); } catch(_) {}
            return;
          }
          // Keep the currently-sounding note in view during playback. Runs
          // regardless of the highlight toggle so the music autoscrolls even
          // when note highlighting is off.
          try { this._followPlaybackCursor(ev); } catch(_) {}
          if (!this.state.enableHighlight) return;
          let usedRangeHighlight = false;
          // Use abcjs native highlighting for timing alignment.
          if (typeof ev.startChar === 'number' && typeof ev.endChar === 'number' && vObj && vObj.rangeHighlight) {
            try {
              // Avoid stale fallback overlays from previous events.
              this._clearTransientHighlights();
              vObj.rangeHighlight(ev.startChar, ev.endChar);
              return;
            } catch(_) {}
          }
          // If char-range highlighting isn't available, keep a lightweight
          // fallback so at least current-note styling still updates.
          if (ev.elements) {
            try {
              const elems = [];
              const visit = (entry) => {
                if (!entry) return;
                if (Array.isArray(entry)) {
                  entry.forEach(visit);
                  return;
                }
                if (entry.nodeType === 1) {
                  elems.push(entry);
                  return;
                }
                // abcjs event payload variants can wrap element arrays.
                if (entry.elemset && Array.isArray(entry.elemset)) {
                  entry.elemset.forEach(visit);
                  return;
                }
                if (entry.svgEl && entry.svgEl.nodeType === 1) {
                  elems.push(entry.svgEl);
                  return;
                }
              };
              visit(ev.elements);
              if (elems.length) {
                this._applyTransientHighlights(elems);
              }
            } catch(_) {}
          }
        }
      });
      this.state.timer = timer;
      return timer;
    } catch (e) {
      console.error('Failed to install timing callbacks:', e);
      return null;
    }
  };

  // --- Key utilities ---
  Viewer.parseKeyFromAbc = function(abc) {
    if (!abc) return null;
    const m = abc.match(/^(K:\s*[^\n\r]+)/m);
    if (!m) return null;
    const raw = m[1].replace(/^K:\s*/, '').trim();
    // Root note like C, G, D#, Eb
    const m2 = raw.match(/^([A-Ga-g])([#b]?)/);
    if (!m2) return null;
    const letter = m2[1].toUpperCase();
    const acc = m2[2] || '';
    const minor = /\bmin\b|\bm\b|\bminor\b|\baeo/i.test(raw) || /[a-g]/.test(m2[1]);
    const map = { C:0, D:2, E:4, F:5, G:7, A:9, B:11 };
    let idx = map[letter];
    if (acc === '#') idx = (idx + 1) % 12;
    if (acc === 'b') idx = (idx + 11) % 12;
    return { index: idx, minor, raw };
  };

  Viewer.keyNameFor = function(index, preferSharps, minor) {
    const sharpNames = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
    const flatNames  = ['C','Db','D','Eb','E','F','Gb','G','Ab','A','Bb','B'];
    const name = (preferSharps ? sharpNames : flatNames)[((index%12)+12)%12];
    return minor ? (name + 'm') : name;
  };

  Viewer.updateKeyLabel = function(currentAbcFiltered) {
    const k = this.parseKeyFromAbc(currentAbcFiltered || this.state.fullAbc || '');
    const labelEl = document.getElementById('currentKeyLabel');
    if (!labelEl) return;
    if (!k) {
      labelEl.textContent = 'K?';
      return;
    }
    const idx = (k.index + (this.state.vt||0)) % 12;
    // Prefer flats when transposing down, sharps when up
    const preferSharps = (this.state.vt||0) >= 0;
    const label = this.keyNameFor(idx, preferSharps, k.minor);
    labelEl.textContent = label;
  };

  // --- Export utilities ---
  Viewer.download = function(filename, mime, dataUrlOrBlob) {
    try {
      const a = document.createElement('a');
      a.style.display = 'none';
      if (dataUrlOrBlob instanceof Blob) {
        const url = URL.createObjectURL(dataUrlOrBlob);
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        a.remove();
      } else {
        a.href = dataUrlOrBlob;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    } catch (e) { console.error('Download failed:', e); }
  };

  Viewer.sanitizeFilename = function(name, fallback) {
    const base = (name || fallback || 'tune').replace(/[^a-z0-9-_ ]/gi, '').trim().replace(/\s+/g, '_');
    return base || (fallback || 'tune');
  };

  Viewer.getCurrentTitle = function(abc) {
    const m = (abc||'').match(/^T:\s*(.+)$/m);
    return m ? m[1].trim() : null;
  };

  Viewer.printSheet = function() {
    try {
      if (!window.ABCJS || typeof ABCJS.renderAbc !== 'function') {
        alert('Printing requires abcjs to be loaded.');
        return;
      }

      const raw = this.getActiveAbcText() || '';
      const normalized = this.ensureKeyHeader(this.normalizeAbc(raw));
      const filtered = applyHarmony(this.filterHeaders(normalized), this.state.harmony);
      const hasTab = this.state.layer && this.state.layer !== 'none';
      const tabSpec = hasTab ? this.instruments[this.state.layer] : null;
      // Mirror the on-screen pipeline so print matches the displayed clef.
      const clefAdjusted = applyClefOverride(filtered, normalizeClefMode(this.state.clef));
      let abcForPrint = (hasTab && this.state.stripChordsForTabs)
        ? this.simplifyForTab(clefAdjusted)
        : clefAdjusted;
      if (!abcForPrint || !abcForPrint.trim()) {
        alert('Nothing to print yet.');
        return;
      }

      // Engrave fresh for US Letter portrait (8.5"×11", 1cm margins). Reusing
      // the on-screen SVG would carry over the screen's auto-fit zoom and
      // screen-tuned measures-per-line; print needs a paper-width layout.
      const DPI = 96;
      const cmPx = DPI / 2.54;                                       // px per cm
      const printableWidthPx = Math.round(8.5 * DPI - 2 * cmPx);     // ~740px
      const printableHeightPx = Math.round(11 * DPI - 2 * cmPx);     // ~981px
      const printOpts = {
        add_classes: true,
        responsive: 'resize',
        visualTranspose: this.getTotalTranspose(),
        staffwidth: printableWidthPx,
        print: true
      };
      // abcjs 6.4.4 silently drops tablature when `wrap` is also set, so for
      // the tab layer we wrap lines in the source (rewrapForTab) instead; the
      // no-tab case keeps the `wrap` option.
      const printPerLine = Math.max(4, Math.min(8, Math.round(printableWidthPx / 150)));
      if (hasTab && tabSpec) {
        printOpts.tablature = [tabSpec];
        abcForPrint = this.rewrapForTab(abcForPrint, printPerLine);
      } else {
        printOpts.wrap = { preferredMeasuresPerLine: printPerLine };
      }

      const styles = `
        :root { color-scheme: light; }
        @page { size: letter portrait; margin: 1cm; }
        html, body {
          margin: 0;
          padding: 0;
          background: #ffffff;
          color: #000000;
          font-family: "Libre Baskerville", "Times New Roman", serif;
        }
        .print-page {
          /* Fill the actual printable area (@page already removed the margins).
             A fixed calc(8.5in - 2cm) overflows whenever the browser's margins
             differ from ours, clipping the right edge — 100% is robust. */
          width: 100%;
          box-sizing: border-box;
          margin: 0;
        }
        /* Each page after the first starts on a fresh sheet. */
        .print-page:not(:first-child) {
          break-before: page;
          page-break-before: always;
        }
        .print-page svg {
          width: 100% !important;
          height: auto !important;
          max-height: ${printableHeightPx}px;
          display: block;
        }
        .abcjs-highlight, .abcjs-cursor, .abcjs-box-second {
          display: none !important;
        }
      `;

      // Render once off-screen at the printable width, then slice the tall SVG
      // into letter-height pages, breaking only in the whitespace between staff
      // systems so no line of music is ever cut in half.
      const safeSvg = (() => {
        const holder = document.createElement('div');
        holder.style.cssText = 'position:absolute;left:-99999px;top:0;width:' + printableWidthPx + 'px;';
        document.body.appendChild(holder);
        try {
          ABCJS.renderAbc(holder, abcForPrint, printOpts);
          const svg = holder.querySelector('svg');
          if (!svg) return '';

          const vb = svg.viewBox && svg.viewBox.baseVal;
          // Crop from the ACTUAL drawn extent (getBBox), not abcjs's viewBox —
          // the viewBox can be narrower/offset from the real ink, which clipped
          // the rightmost notes. A small pad keeps edge stems/barlines off the
          // margin. Fall back to the viewBox if getBBox is unavailable.
          let bbox = null; try { bbox = svg.getBBox(); } catch (_) { bbox = null; }
          const padX = 6, padY = 6;
          const contentX = (bbox ? bbox.x : (vb ? vb.x : 0)) - padX;
          const contentW = (bbox ? bbox.width : ((vb && vb.width) || svg.clientWidth || printableWidthPx)) + padX * 2;
          const contentTop = (bbox ? bbox.y : (vb ? vb.y : 0)) - padY;
          const contentH = (bbox ? bbox.height : ((vb && vb.height) || svg.clientHeight || 0)) + padY * 2;
          const bottomAll = contentTop + contentH;

          // One displayed page worth of height, expressed in viewBox units.
          // 0.98 leaves a hair of slack so rounding never spills a blank page.
          const displayScale = printableWidthPx / Math.max(1, contentW);
          const pageHeightVb = (printableHeightPx * 0.98) / Math.max(0.0001, displayScale);

          const makePage = (winY, winH) => {
            const clone = svg.cloneNode(true);
            clone.setAttribute('viewBox', `${contentX} ${winY} ${contentW} ${winH}`);
            clone.removeAttribute('width');
            clone.removeAttribute('height');
            clone.setAttribute('preserveAspectRatio', 'xMinYMin meet');
            clone.setAttribute('style', 'display:block;width:100%;height:auto;');
            return `<div class="print-page">${new XMLSerializer().serializeToString(clone)}</div>`;
          };

          // Short tune that already fits on one page: emit it whole.
          if (!(contentH > 0) || contentH <= pageHeightVb) {
            return makePage(contentTop, contentH || pageHeightVb);
          }

          // Union every drawn element's vertical extent into occupied "bands"
          // (≈ staff systems). The whitespace between bands is where it's safe
          // to break.
          const ivs = [];
          svg.querySelectorAll('path,rect,ellipse,use,text,polygon,line,circle').forEach((el) => {
            let bb; try { bb = el.getBBox(); } catch (_) { return; }
            if (!bb || bb.height <= 0 || bb.width <= 0) return;
            ivs.push([bb.y, bb.y + bb.height]);
          });
          ivs.sort((a, b) => a[0] - b[0]);
          const bands = [];
          ivs.forEach(([t, b]) => {
            const last = bands[bands.length - 1];
            if (last && t <= last[1]) last[1] = Math.max(last[1], b);
            else bands.push([t, b]);
          });

          // Pack bands into pages, filling each page as full as possible: keep
          // adding systems until the next one would overflow the page, then cut
          // in the whitespace gap right before it. (Don't weight by gap size —
          // a few oversized gaps around section labels would otherwise force
          // early, uneven breaks.)
          const boundaries = [contentTop];
          let pageStart = contentTop;
          for (let i = 0; i < bands.length; i++) {
            const top = bands[i][0], bottom = bands[i][1];
            const prevBottom = i > 0 ? bands[i - 1][1] : contentTop;
            // Only break if something already occupies this page (prevBottom >
            // pageStart); a single system taller than a page keeps its own page.
            if (bottom - pageStart > pageHeightVb && prevBottom > pageStart) {
              const cut = (prevBottom + top) / 2; // midpoint of the gap
              boundaries.push(cut);
              pageStart = cut;
            }
          }
          boundaries.push(bottomAll);

          const pages = [];
          for (let i = 0; i < boundaries.length - 1; i++) {
            pages.push(makePage(boundaries[i], boundaries[i + 1] - boundaries[i]));
          }
          return pages.join('\n');
        } finally {
          try { document.body.removeChild(holder); } catch (_) {}
        }
      })();

      const html = `
        <!DOCTYPE html>
        <html lang="en">
          <head>
            <meta charset="utf-8">
            <title>Print Music</title>
            <style>${styles}</style>
          </head>
          <body>
            ${safeSvg}
          </body>
        </html>
      `;

      const blob = new Blob([html], { type: 'text/html' });
      const blobUrl = URL.createObjectURL(blob);
      // NOTE: do NOT pass `noopener` here — with it, window.open() returns null
      // by spec even on success, which both fires a false "enable pop-ups" alert
      // and loses the reference we need to drive print()/close().
      const printWindow = window.open(blobUrl, '_blank', 'width=960,height=720');
      if (!printWindow) {
        URL.revokeObjectURL(blobUrl);
        alert('Allow pop-ups to print the music.');
        return;
      }
      setTimeout(() => {
        try { URL.revokeObjectURL(blobUrl); } catch (_) {}
      }, 60000);

      const finish = () => {
        setTimeout(() => {
          try { printWindow.focus(); printWindow.print(); } catch (_) {}
          setTimeout(() => { try { printWindow.close(); } catch (_) {} }, 300);
        }, 120);
      };
      if (printWindow.document.readyState === 'complete') finish();
      else printWindow.addEventListener('load', finish, { once: true });
    } catch (e) {
      console.error('Print failed:', e);
      alert('Printing is not available right now.');
    }
  };

  Viewer.exportAbcCurrent = function() {
    const input = document.getElementById(this.state.inputId);
    if (!input) return;
    const abc = input.value || '';
    const title = this.getCurrentTitle(abc) || 'tune';
    const fname = this.sanitizeFilename(title, 'tune') + '.abc';
    const blob = new Blob([abc], { type: 'text/plain;charset=utf-8' });
    this.download(fname, 'text/plain', blob);
  };

  Viewer.exportAbcFull = function() {
    let abc = this.state.fullAbc || '';
    if (!abc) {
      const input = document.getElementById(this.state.inputId);
      abc = input ? (input.value || '') : '';
    }
    const title = this.getCurrentTitle(abc) || 'collection';
    const fname = this.sanitizeFilename(title, 'collection') + '.abc';
    const blob = new Blob([abc], { type: 'text/plain;charset=utf-8' });
    this.download(fname, 'text/plain', blob);
  };

  Viewer.exportPng = function() {
    try {
      const svg = document.querySelector('#' + this.state.paperId + ' svg');
      if (!svg) { alert('Nothing to export yet.'); return; }
      const clone = svg.cloneNode(true);
      // Ensure chosen theme colors render correctly
      const fg = this.state.theme.fg || '#000000';
      const bg = this.state.theme.bg || '#ffffff';
      clone.querySelectorAll('text').forEach(t => t.setAttribute('fill', fg));
      clone.querySelectorAll('path').forEach(p => p.setAttribute('stroke', fg));
      const xml = new XMLSerializer().serializeToString(clone);
      const svg64 = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
      const img = new Image();
      img.onload = () => {
        const vb = (clone.getAttribute('viewBox') || '').split(/\s+/).map(Number);
        const w = vb.length === 4 ? vb[2] : clone.clientWidth || 1400;
        const h = vb.length === 4 ? vb[3] : clone.clientHeight || 600;
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(w);
        canvas.height = Math.ceil(h);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = bg;
        ctx.fillRect(0,0,canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
        const abc = document.getElementById(this.state.inputId)?.value;
        const fname = this.sanitizeFilename(this.getCurrentTitle(abc), 'tune') + '.png';
        this.download(fname, 'image/png', canvas.toDataURL('image/png'));
      };
      img.onerror = () => alert('SVG to PNG conversion failed.');
      img.src = svg64;
    } catch (e) {
      console.error('PNG export failed:', e);
      alert('PNG export failed');
    }
  };

  Viewer.exportMidi = async function() {
    try {
      const abc = document.getElementById(this.state.inputId)?.value || '';
      // Ensure the MIDI plugin is present; try to lazy-load if missing
      const ensureMidi = async () => {
        const hasSynthApi = () => !!(window.ABCJS && ABCJS.synth && typeof ABCJS.synth.getMidiFile === 'function');
        const hasLegacyApi = () => !!(window.ABCJS && ABCJS.midi && typeof ABCJS.midi.getMidiFile === 'function');
        try {
          if (hasSynthApi() || hasLegacyApi()) return true;
          if (this._loadingMidiPlugin) {
            return new Promise((resolve) => {
              const chk = () => {
                if (hasSynthApi() || hasLegacyApi()) resolve(true);
                else setTimeout(chk, 100);
              };
              chk();
            });
          }
          this._loadingMidiPlugin = true;
          const loadScript = (src) => new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = src;
            s.async = true;
            s.onload = () => resolve(true);
            s.onerror = () => reject(new Error('Failed to load ' + src));
            document.head.appendChild(s);
          });
          const sources = [
            '/abcjs/abcjs-plugin-min.js',
            'https://cdn.jsdelivr.net/npm/abcjs@6.4.4/dist/abcjs-plugin-min.js',
            'https://unpkg.com/abcjs@6.4.4/dist/abcjs-plugin-min.js',
            'https://cdn.jsdelivr.net/npm/abcjs@6.4.4/dist/abcjs-min.js'
          ];
          for (const src of sources) {
            try {
              await loadScript(src);
            } catch (error) {
              console.warn('ABCViewer: MIDI bundle load failed for', src, error);
              continue;
            }
            if (hasSynthApi() || hasLegacyApi()) {
              break;
            }
          }
          this._loadingMidiPlugin = false;
          return hasSynthApi() || hasLegacyApi();
        } catch (_) {
          this._loadingMidiPlugin = false;
          return false;
        }
      };
      const midiOk = await ensureMidi();
      if (!midiOk) {
        alert('MIDI export not available. Ensure abcjs-basic with synth support is loaded.');
        return;
      }
      const midiGet = ABCJS?.synth?.getMidiFile || ABCJS?.midi?.getMidiFile;
      if (typeof midiGet === 'function') {
        // 1) Prefer encoded data URI
        let res = midiGet(abc, { midiOutputType: 'encoded', midiTranspose: this.getTotalTranspose() });
        if (typeof res === 'string') {
          if (res.startsWith('data:audio/midi')) {
            const fname = this.sanitizeFilename(this.getCurrentTitle(abc), 'tune') + '.mid';
            this.download(fname, 'audio/midi', res);
            return;
          }
          const m = res.match(/href=["'](data:audio\/midi[^"']+)["']/i);
          if (m && m[1]) {
            const fname = this.sanitizeFilename(this.getCurrentTitle(abc), 'tune') + '.mid';
            this.download(fname, 'audio/midi', m[1]);
            return;
          }
        }
        // 2) Try binary output and build a Blob
        let bin = midiGet(abc, { midiOutputType: 'binary', midiTranspose: this.getTotalTranspose() });
        if (bin && (bin.byteLength || (typeof Uint8Array !== 'undefined' && bin instanceof Uint8Array))) {
          const blob = new Blob([bin], { type: 'audio/midi' });
          const fname = this.sanitizeFilename(this.getCurrentTitle(abc), 'tune') + '.mid';
          this.download(fname, 'audio/midi', blob);
          return;
        }
        // 3) Try with the current visual object source
        const vObjAlt = this.state.lastVisualObj || this.render(true);
        if (vObjAlt) {
          let res2 = midiGet(vObjAlt, { midiOutputType: 'encoded', midiTranspose: this.getTotalTranspose() });
          if (typeof res2 === 'string' && res2.startsWith('data:audio/midi')) {
            const fname = this.sanitizeFilename(this.getCurrentTitle(abc), 'tune') + '.mid';
            this.download(fname, 'audio/midi', res2);
            return;
          }
          const m2 = typeof res2 === 'string' ? res2.match(/href=["'](data:audio\/midi[^"']+)["']/i) : null;
          if (m2 && m2[1]) {
            const fname = this.sanitizeFilename(this.getCurrentTitle(abc), 'tune') + '.mid';
            this.download(fname, 'audio/midi', m2[1]);
            return;
          }
        }
      }
      if (ABCJS?.synth?.CreateSynth) {
        const vObj = this.render(true, true);
        const synth = new ABCJS.synth.CreateSynth();
        await synth.init({ visualObj: vObj, options: { midiTranspose: this.getTotalTranspose() } });
        if (synth.downloadMidi) {
          const dataUrl = await synth.downloadMidi();
          if (dataUrl) {
            const fname = this.sanitizeFilename(this.getCurrentTitle(abc), 'tune') + '.mid';
            this.download(fname, 'audio/midi', dataUrl);
            return;
          }
        }
      }
      alert('MIDI export not available. Ensure abcjs-basic with synth support is loaded.');
    } catch (e) {
      console.error('MIDI export failed:', e);
      alert('MIDI export failed');
    }
  };

  // --- Sizing helper ---
  Viewer.updatePaperHeight = function() {
    const paper = document.getElementById(this.state.paperId);
    if (!paper) return;
    // On larger screens the music pane is a flex child that should fill the
    // fixed-height layout, so force #paper to 100%. On narrow screens the pane
    // has a fixed CSS height and scrolls; here we let #paper grow to its
    // natural content height so a long tune overflows the pane (and the
    // playback cursor can autoscroll through it) instead of being shrunk to
    // fit. Fullscreen always fills the viewport regardless of width.
    const isWide = (global.innerWidth || 0) >= 640;
    const fillHeight = isWide || !!this.state.isFullscreen;
    const wrapper = paper.parentElement;
    if (wrapper) {
      if (fillHeight) wrapper.style.height = '100%';
      else wrapper.style.removeProperty('height');
      wrapper.style.display = wrapper.style.display || 'flex';
      wrapper.style.flexDirection = wrapper.style.flexDirection || 'column';
    }
    if (fillHeight) paper.style.height = '100%';
    else paper.style.removeProperty('height');
    paper.style.display = paper.style.display || 'flex';
    paper.style.flexDirection = paper.style.flexDirection || 'column';
  };

  // --- Screen wake lock (focus mode) ---
  // Keep the display awake while the tune is on screen in full-screen focus
  // mode, so the OS power-saving settings don't blank the monitor mid-tune and
  // lose the music. Uses the Screen Wake Lock API where available and silently
  // no-ops otherwise (e.g. unsupported browser or insecure context).
  Viewer.acquireWakeLock = async function() {
    try {
      if (!('wakeLock' in navigator)) return;
      if (this._wakeLock) return; // already held
      const lock = await navigator.wakeLock.request('screen');
      this._wakeLock = lock;
      // The lock is auto-released when the tab is hidden/minimised; clear our
      // handle so a later visibility change can re-request it.
      try { lock.addEventListener('release', () => { if (this._wakeLock === lock) this._wakeLock = null; }); } catch(_) {}
      // Re-acquire when the page becomes visible again if we're still in focus
      // mode. Bind the visibility listener only once.
      if (!this._wakeLockVisBound) {
        this._wakeLockVisBound = true;
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible' && this.state.isFullscreen && !this._wakeLock) {
            this.acquireWakeLock();
          }
        });
      }
    } catch (_) { /* wake lock unavailable or denied; ignore */ }
  };

  Viewer.releaseWakeLock = function() {
    try {
      const lock = this._wakeLock;
      this._wakeLock = null;
      if (lock && typeof lock.release === 'function') lock.release();
    } catch (_) { /* no-op */ }
  };

  // --- Expand to full screen ---
  // Toggles the music pane (the scrollable wrapper around #paper) into a
  // fixed, full-viewport overlay. render()'s auto-fit measures the paper box,
  // and the ResizeObserver re-renders on size change, so the engraving refits
  // to the larger area on its own; we also force one render to refit promptly.
  Viewer.wireExpandToggle = function() {
    const btn = document.getElementById('expandToggle');
    const paper = document.getElementById(this.state.paperId);
    if (!btn || !paper) return;
    const pane = paper.parentElement;
    if (!pane) return;
    // The transport group (play / repeat / harmony / expand). Kept visible in
    // fullscreen by floating it as a fixed toolbar over the music.
    const controls = document.getElementById('tuneQuickControls');

    // Inject the fullscreen styles once (shared across collection pages).
    if (!document.getElementById('abc-fullscreen-style')) {
      const st = document.createElement('style');
      st.id = 'abc-fullscreen-style';
      st.textContent = [
        '.abc-fullscreen{position:fixed !important;inset:0 !important;z-index:9999 !important;',
        'margin:0 !important;border-radius:0 !important;max-width:none !important;width:100vw !important;',
        'height:100vh !important;height:100dvh !important;}',
        'body.abc-fullscreen-active{overflow:hidden !important;}',
        // Float the transport controls over the fullscreen music (no ancestor
        // creates a containing block, so fixed is relative to the viewport).
        '.abc-fs-controls{position:fixed !important;top:0.75rem;right:0.75rem;z-index:10000 !important;',
        'padding:0.375rem;border-radius:0.5rem;background:rgba(17,24,39,0.92);',
        'box-shadow:0 4px 16px rgba(0,0,0,0.5);transition:opacity 0.3s ease;}',
        // Auto-hidden state: fade out and stop intercepting taps so the music
        // underneath stays interactive.
        '.abc-fs-controls.abc-fs-controls-hidden{opacity:0 !important;pointer-events:none !important;}'
      ].join('');
      document.head.appendChild(st);
    }

    const setLabel = (expanded) => {
      // Keep the 4-way-arrow icon; only swap the accessible label/state.
      const label = expanded ? 'Exit full screen' : 'Expand tune to full screen';
      btn.setAttribute('aria-pressed', expanded ? 'true' : 'false');
      btn.setAttribute('aria-label', label);
      btn.title = label;
    };

    const refit = () => {
      try { this.ensureResponsiveSvgs(); } catch(_) {}
      try { this.updatePaperHeight(); } catch(_) {}
      try { this._autoScale = 1; this.render(); } catch(_) {}
    };

    // Auto-hide the floating controls after a few idle seconds in fullscreen,
    // revealing them again on any pointer activity over the music.
    const HIDE_DELAY_MS = 3000;
    const clearHideTimer = () => {
      if (this._fsHideTimer) { clearTimeout(this._fsHideTimer); this._fsHideTimer = null; }
    };
    const scheduleHide = () => {
      clearHideTimer();
      if (!this.state.isFullscreen) return;
      this._fsHideTimer = setTimeout(() => {
        if (this.state.isFullscreen && controls) controls.classList.add('abc-fs-controls-hidden');
      }, HIDE_DELAY_MS);
    };
    const revealControls = () => {
      if (!this.state.isFullscreen) return;
      if (controls) controls.classList.remove('abc-fs-controls-hidden');
      scheduleHide();
    };
    if (!this._fsActivityBound) {
      this._fsActivityBound = true;
      ['pointermove', 'pointerdown', 'touchstart', 'keydown'].forEach(evt => {
        document.addEventListener(evt, () => revealControls(), { passive: true });
      });
    }

    const setExpanded = (expanded) => {
      this.state.isFullscreen = expanded;
      pane.classList.toggle('abc-fullscreen', expanded);
      document.body.classList.toggle('abc-fullscreen-active', expanded);
      if (controls) controls.classList.toggle('abc-fs-controls', expanded);
      setLabel(expanded);
      if (expanded) {
        if (controls) controls.classList.remove('abc-fs-controls-hidden');
        scheduleHide();
        try { this.acquireWakeLock(); } catch(_) {}
      } else {
        clearHideTimer();
        if (controls) controls.classList.remove('abc-fs-controls-hidden');
        try { this.releaseWakeLock(); } catch(_) {}
      }
      // Let layout settle before refitting to the new box size.
      try { requestAnimationFrame(() => requestAnimationFrame(refit)); } catch(_) { refit(); }
    };

    btn.addEventListener('click', () => setExpanded(!this.state.isFullscreen));

    if (!this._fullscreenEscBound) {
      this._fullscreenEscBound = true;
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && this.state.isFullscreen) setExpanded(false);
      });
    }

    setLabel(false);
  };

  // --- Responsiveness helper ---
  Viewer.ensureResponsiveSvgs = function() {
    const paper = document.getElementById(this.state.paperId);
    if (!paper) return;
    const svgs = paper.querySelectorAll('svg');
    svgs.forEach(svg => {
      try {
        svg.removeAttribute('width');
        svg.removeAttribute('height');
        svg.style.maxWidth = '100%';
        svg.style.width = '100%';
        svg.style.height = 'auto';
        svg.style.maxHeight = 'none';
        svg.style.display = 'block';
        const container = svg.closest('.abcjs-container');
        // Ensure viewBox exists for proper scaling
        if (!svg.getAttribute('viewBox')) {
          const bb = svg.getBBox();
          const w = Math.ceil(bb.width || svg.clientWidth || 1200);
          const h = Math.ceil(bb.height || svg.clientHeight || 400);
          svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
        }
      } catch(_) {}
    });
    try { this.applyRenderScale(); } catch(_) {}
  };

  Viewer.applyRenderScale = function() {
    try {
      const paper = document.getElementById(this.state.paperId);
      if (!paper) return;
      const svgs = paper.querySelectorAll('svg');
      // Height is governed by the auto-fit scale + the scrollable paper pane,
      // not a hard CSS cap — capping here letterboxed/shrank tall tunes. Clear
      // any stale max-height so the rendered scale is what shows.
      svgs.forEach(svg => {
        try {
          svg.style.maxHeight = 'none';
        } catch(_) {}
      });
    } catch (e) { /* no-op */ }
  };

  Viewer.__jamBuddySingleton = true;
  global.ABCViewer = Viewer;
})(window);
