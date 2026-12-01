#!/usr/bin/env python3
"""Index public web ABC files. Publish metadata/links only, never the source scores."""
import concurrent.futures
import threading
import hashlib
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUTPUT = ROOT / 'public/tune-index/index.json'
MAX_BYTES = 8_000_000
CACHE = ROOT / 'scripts/tune-index/.cache'
FETCH_LOCK = threading.Lock()
LAST_FETCH = 0.0
# Hosts this job never contacts. JC's archive is a one-person server; its records are frozen
# from the last successful crawl (see README) rather than re-downloaded every week.
BLOCKED_HOSTS = {'trillian.mit.edu'}
# JC files recovered from the Wayback Machine into stewing-co/jambuddy-abc. Mirrored files are
# indexed from a local checkout of that repo and linked on GitHub, so app imports don't touch JC.
JC_PREFIX = 'https://trillian.mit.edu/~jc/music/book/'
JC_MIRROR_RAW = 'https://raw.githubusercontent.com/stewing-co/jambuddy-abc/main/sources/jc/'
JC_MIRROR_DIR = Path(os.environ.get('JC_MIRROR_DIR', ROOT.parent / 'jambuddy-abc/sources/jc'))
# HTTP statuses that mean the file is gone, not temporarily unavailable.
GONE = {403, 404, 410}


class NoTunes(ValueError):
    """A readable ABC file that contains no indexable tunes (title page, contents, fragment)."""


class Links(HTMLParser):
    def __init__(self):
        super().__init__()
        self.links = []

    def handle_starttag(self, tag, attrs):
        if tag.lower() == 'a':
            self.links.extend(value for key, value in attrs if key.lower() == 'href' and value)


def fetch(url):
    global LAST_FETCH
    if urllib.parse.urlsplit(url).hostname in BLOCKED_HOSTS:
        raise ValueError(f'Not contacting {urllib.parse.urlsplit(url).hostname}')
    cache = CACHE / hashlib.sha256(url.encode()).hexdigest()
    if cache.exists() and time.time() - cache.stat().st_mtime < 6 * 86400:
        return cache.read_bytes()
    with FETCH_LOCK:
        time.sleep(max(0, 0.22 - (time.monotonic() - LAST_FETCH)))
        LAST_FETCH = time.monotonic()
    if urllib.parse.urlsplit(url).scheme != 'https':
        raise ValueError('Only HTTPS sources are supported')
    request = urllib.request.Request(url, headers={'User-Agent': 'JamBuddyTuneIndex/1.0 (+https://jambuddy.live)'})
    # Retry transient network errors (e.g. intermittent "Network is unreachable" on CI runners)
    # and server-side 429/5xx responses; other HTTP errors fail immediately.
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=25) as response:
                if urllib.parse.urlsplit(response.url).scheme != 'https':
                    raise ValueError('Insecure redirect')
                data = response.read(MAX_BYTES + 1)
            break
        except urllib.error.HTTPError as error:
            if attempt == 2 or not (error.code == 429 or error.code >= 500):
                raise
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if attempt == 2:
                raise
        time.sleep(5 * (attempt + 1))
    if len(data) > MAX_BYTES:
        raise ValueError('Source exceeds size limit')
    CACHE.mkdir(parents=True, exist_ok=True)
    cache.write_bytes(data)
    return data


def discover(page, html):
    parser = Links()
    parser.feed(html)
    host = urllib.parse.urlsplit(page).hostname
    return sorted({urllib.parse.urljoin(page, link) for link in parser.links
                   if urllib.parse.urlsplit(urllib.parse.urljoin(page, link)).hostname == host
                   and urllib.parse.urlsplit(urllib.parse.urljoin(page, link)).scheme == 'https'
                   and urllib.parse.urlsplit(link).path.lower().endswith('.abc')})


def fields(text, key):
    # [ \t]* rather than \s*: an empty field must not swallow the following line.
    return [value.strip() for value in re.findall(r'^' + key + r':[ \t]*(\S[^\r\n]*)', text, re.M)]


def part_titles(part):
    # Set files (e.g. JC's NEFR and Barnes books) title each tune with P: instead of T:.
    # Plain part sequences such as "AABB" or "A2B2" have no lowercase letters.
    return [value for value in fields(part, 'P') if re.search(r'[a-z]', value)]


def index_abc(text, url, source, encoding="utf-8", identity_url=None):
    text = text.replace('\r\n', '\n').replace('\r', '\n').lstrip('\ufeff')
    if re.search(r'<(?:!doctype|html|body)\b', text, re.I):
        raise ValueError('HTML returned instead of ABC')
    result = []
    for ordinal, part in enumerate(re.split(r'(?m)(?=^X:\s*\S)', text)[1:]):
        titles = list(dict.fromkeys(fields(part, 'T') or part_titles(part)))
        keys = fields(part, 'K')
        if not titles or not keys:
            continue
        x = fields(part, 'X')[0]
        # Ordinal disambiguates collections which repeat X numbers.
        # identity_url keeps IDs stable when a file moves (e.g. JC files now served from the mirror).
        identity = hashlib.sha256(f'{identity_url or url}#{ordinal}:{x}'.encode()).hexdigest()[:24]
        music = '\n'.join(line.strip() for line in part.splitlines()
                          if line.strip() and not re.match(r'^(?:[XTNSZH]:|%)', line))
        result.append({'id': identity, 'titles': titles, 'key': keys[0],
                       'rhythm': next(iter(fields(part, 'R')), ''), 'url': url,
                       'x': x, 'ordinal': ordinal, 'source': source['id'], 'encoding': encoding,
                       'setting': hashlib.sha256(music.encode()).hexdigest()[:24]})
    if not result:
        raise NoTunes('No valid ABC tunes found')
    return result


def decode(data, encoding='utf-8'):
    try:
        return data.decode(encoding), encoding
    except UnicodeDecodeError:
        return data.decode('windows-1252'), 'windows-1252'


def jc_relative(url):
    """Path of a JC file under music/book/, whether linked at JC or on the mirror. None otherwise."""
    for prefix in (JC_PREFIX, JC_MIRROR_RAW):
        if url.startswith(prefix):
            return urllib.parse.unquote(url[len(prefix):])
    return None


def jc_mirror_records(url, source, mirror_dir):
    """Index the mirrored copy of a JC file, linked on GitHub. None when there is no usable copy."""
    relative = jc_relative(url)
    if relative is None or mirror_dir is None:
        return None
    path = Path(mirror_dir) / relative
    if '..' in Path(relative).parts or not path.is_file():
        return None
    text, encoding = decode(path.read_bytes(), source.get('encoding', 'utf-8'))
    try:
        return index_abc(text, JC_MIRROR_RAW + urllib.parse.quote(relative, safe='/,'), source, encoding,
                         identity_url=url)
    except ValueError:
        return None


def build(sources, previous=None, loader=fetch, pause=time.sleep, jc_mirror=None):
    old = (previous or {}).get('tunes', [])
    tunes, reports = [], []
    for source in sources:
        if source.get('frozen'):
            # Never fetched. The JC manifest lists a few ids twice; handle each id only once.
            if any(report['id'] == source['id'] for report in reports):
                continue
            # Files with a copy in the Wayback mirror are re-indexed from it and linked on GitHub;
            # the rest keep their frozen records.
            seen_ids, mirrored = set(), set()
            for url in source.get('files', []):
                records = jc_mirror_records(url, source, jc_mirror)
                if records:
                    mirrored.add(jc_relative(url))
                    for tune in records:
                        if tune['id'] not in seen_ids:
                            seen_ids.add(tune['id'])
                            tunes.append(tune)
            for tune in old:
                if tune['source'] == source['id'] and tune['id'] not in seen_ids \
                        and jc_relative(tune['url']) not in mirrored:
                    seen_ids.add(tune['id'])
                    tunes.append(tune)
            reports.append({'id': source['id'], 'name': source['name'], 'stale': False, 'failures': [],
                            'frozen': True, 'mirrored_files': len(mirrored)})
            continue
        failures, skipped = [], []
        try:
            urls = source.get('files') or discover(source['page'], loader(source['page']).decode('utf-8', errors='replace'))
            if not urls or len(urls) > source['max_files']:
                raise ValueError('Unexpected collection file count')
        except Exception as error:
            retained = [tune for tune in old if tune['source'] == source['id']]
            if not retained:
                raise RuntimeError(f"Cannot initialize {source['id']}: {error}") from error
            tunes.extend(retained)
            reports.append({'id': source['id'], 'name': source['name'], 'stale': True, 'failures': [str(error)]})
            continue
        def load_file(url):
            text, encoding = decode(loader(url), source.get('encoding', 'utf-8'))
            return index_abc(text, url, source, encoding)

        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            futures = {pool.submit(load_file, url): url for url in urls}
            for future in concurrent.futures.as_completed(futures):
                url = futures[future]
                try:
                    tunes.extend(future.result())
                except NoTunes as error:
                    # The file downloaded and is ABC, not an error page, but holds no tunes (title or
                    # contents page, fragment). That is the source's real answer, so drop any earlier
                    # records for it rather than keeping them and flagging the source stale forever.
                    skipped.append(url + ': ' + str(error))
                except Exception as error:
                    retained = [tune for tune in old if tune['source'] == source['id'] and tune['url'] == url]
                    tunes.extend(retained)
                    if not retained and isinstance(error, urllib.error.HTTPError) and error.code in GONE:
                        # A dead link that never had tunes: nothing is stale, so don't flag the source.
                        skipped.append(url + ': ' + str(error))
                    else:
                        failures.append(url + ': ' + str(error))
        print(f"{source['id']}: {len(tunes)} total settings, {len(failures)} failed files, {len(skipped)} skipped", flush=True)
        if not source.get('optional') and not any(tune['source'] == source['id'] for tune in tunes):
            raise RuntimeError(f"No tunes available for {source['id']}")
        report = {'id': source['id'], 'name': source['name'], 'stale': bool(failures), 'failures': failures}
        if skipped:
            report['skipped'] = sorted(skipped)
        reports.append(report)
    if not tunes:
        raise ValueError('Refusing to publish an empty index')
    return {'version': 1, 'sources': reports, 'tunes': sorted(tunes, key=lambda tune: tune['id'])}


def main():
    sources = json.loads((ROOT / 'scripts/tune-index/sources.json').read_text())['sources']
    discovered = ROOT / 'scripts/tune-index/jc-sources.json'
    if discovered.exists():
        # JC's archive is no longer crawled: keep its last indexed records as they are.
        sources.extend(dict(source, optional=True, frozen=True)
                       for source in json.loads(discovered.read_text())['sources'])
    previous = json.loads(OUTPUT.read_text()) if OUTPUT.exists() else None
    mirror = JC_MIRROR_DIR if JC_MIRROR_DIR.is_dir() else None
    if mirror is None:
        print(f'::warning::JC mirror not found at {JC_MIRROR_DIR}; JC records stay frozen', flush=True)
    catalog = build(sources, previous, jc_mirror=mirror)
    payload = json.dumps(catalog, ensure_ascii=False, separators=(',', ':')) + '\n'
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    temporary = OUTPUT.with_suffix('.pending')
    temporary.write_text(payload)
    temporary.replace(OUTPUT)
    print(f"Indexed {len(catalog['tunes'])} web settings from {len(catalog['sources'])} collections")
    for source in catalog['sources']:
        print(source['id'], 'stale' if source['stale'] else 'current', len(source['failures']), 'failed files',
              len(source.get('skipped', [])), 'skipped')


if __name__ == '__main__':
    main()
